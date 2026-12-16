import type { Piece } from 'muggle-string';
import lex from 'pug-lexer';
import parse from 'pug-parser';
import type { Attribute, Block, BlockComment, Comment, Mixin, MixinBlock, Node, Tag, Text } from './ast.js';

export interface CompileResult extends Template {
	/**
	 * The HTML, as ranges of the template. A range without `text` keeps the template text at `start`..`end`; a range
	 * with `text` is HTML that stands for `start`..`end`, such as `<` at the start of a tag, `>` at the end of its
	 * head, or `"` in place of the `.` of a class literal. A string, an end tag, stands for no range. The ranges of a
	 * mixin are where it is called, once for each call; `piecesAsWritten` has them once, where they are written.
	 */
	pieces: Piece[];
	/**
	 * The first error that pug reports for the template. The lines it fails on are left empty, one at a time, until
	 * pug accepts the rest, so `pieces` and `ast` still cover the other lines. Without one, the error of mixins that
	 * repeat more calls than `pieces` has.
	 */
	error: CompileError | undefined;
}

/** A template that pug has parsed, as plain data. */
export interface Template {
	/** The template as given. */
	source: string;
	/**
	 * The AST of pug-parser for the template, with the lines that pug fails on left empty (see the `error` of `compile`). Lines and
	 * columns are pug's: 1-based, in the template as given.
	 */
	ast: Block;
	/**
	 * The end of the source text that starts at an offset, which the AST does not have: of a text, an attribute, or the
	 * head of a tag, a mixin or a call.
	 */
	ends: Map<number, number>;
}

export interface CompileError {
	/**
	 * pug's code, such as `PUG:NO_END_BRACKET`, the code or name of another error that pug throws, such as `TypeError`,
	 * or `MUGGLE_PUG:MIXIN_REPEATS`.
	 */
	code: string;
	/** pug's message, without its code frame. */
	message: string;
	/** Where pug reports the error, as an offset of the template; where it stops, for an error without a position. */
	offset: number;
	/** The 0-based line of `offset`. */
	line: number;
	/** The 0-based column of `offset`, in UTF-16 code units. */
	column: number;
}

interface Lines {
	/** The offset of the first char of each line; the first line starts after a byte order mark. */
	starts: number[];
	/** The offset of the end of each line, before its line break. */
	ends: number[];
	/** The length of the spaces and tabs at the start of each line. */
	indents: number[];
}

interface Emitter extends Pick<Template, 'source' | 'ends'> {
	lines: Lines;
	/** The HTML so far, with each mixin definition as itself where it is written if there are `runs`. */
	pieces: (Piece | Mixin)[];
	/** What the calls run, to emit mixins where they are called; without it, mixins are emitted where they are written. */
	runs: Runs | undefined;
}

interface Runs {
	/** The end of the source text of each definition. */
	definitionEnds: Map<Mixin, number>;
	/** The definition that a call by a name runs: as in pug the last one so far, or else the first one to come. */
	mixins: Map<string, Mixin>;
	/** The calls whose mixins are being emitted, the innermost last. */
	calls: Call[];
	/** The definitions that a call has emitted. */
	called: Set<Mixin>;
	/** The calls and `block`s that have been replaced by what they stand for. */
	replaced: Set<Mixin | MixinBlock>;
	repeats: Repeats;
}

interface Repeats {
	/** How often a call or `block` has been replaced again. */
	count: number;
	/** The first one left out for `maxRepeats`. */
	leftOut: Mixin | MixinBlock | undefined;
}

interface Call {
	call: Mixin;
	mixin: Mixin;
	/** The end of the source text of the call, with its block once that is emitted. */
	end: number;
	/** Whether the mixin has emitted the block of the call. */
	placed: boolean;
}

/**
 * How often the calls and `block`s of a template can be replaced again, after the first time of each: mixins that
 * call each other twice would double the HTML with each mixin. What is left out is an error of the template.
 */
const maxRepeats = 10_000;

/** pug's error, with a 1-based line and column. */
interface PugError {
	code: string;
	msg: string;
	line: number;
	column: number;
}

/**
 * Compiles a pug template to HTML for tools, not as pug renders it: HTML that an HTML parser reads as the elements,
 * attributes, text and comments written in the template, each from the template text where it can be. Conditionals,
 * loops and code add the markup inside them once, without being evaluated; a mixin adds its markup where it is called,
 * or where it is defined if nothing calls it; doctypes, includes, extends and filters add none.
 *
 * pug is given the template without the indentation that all its lines share, as Vue gives a pug template to pug.
 */
export function compile(source: string): CompileResult {
	const lines = scanLines(source);
	// the lines that pug is given empty: blank lines, and the lines that it fails on
	const emptied = new Uint8Array(lines.starts.length);
	let shared = Infinity;
	for (let i = 0; i < lines.starts.length; i++) {
		if (lines.indents[i] === lines.ends[i]! - lines.starts[i]!) {
			emptied[i] = 1;
		}
		else {
			shared = Math.min(shared, lines.indents[i]!);
		}
	}
	const shifts = lines.indents.map(indent => Math.min(indent, shared));
	let error: CompileError | undefined;

	while (true) {
		let input = '';
		for (let i = 0; i < lines.starts.length; i++) {
			if (i > 0) {
				input += '\n';
			}
			if (!emptied[i]) {
				input += source.slice(lines.starts[i]! + shifts[i]!, lines.ends[i]);
			}
		}

		const lexer = new lex.Lexer(input);
		let tokens: lex.Token[];
		try {
			tokens = lexer.getTokens();
		}
		catch (thrown) {
			// the token that failed starts after the last one lexed
			const last = lexer.tokens[lexer.tokens.length - 1]?.loc.end;
			const after = last ? offsetAt(lines, last.line, last.column + shifts[last.line - 1]!) : 0;
			error ??= toCompileError(source, lines, thrown, after, shifts);
			emptyLineAt(source, lines, emptied, after);
			continue;
		}

		const ends = new Map<number, number>();
		let head = -1;
		let hasMixins = false;
		for (const token of tokens) {
			const { start, end } = token.loc;
			start.column += shifts[start.line - 1]!;
			end.column += shifts[end.line - 1]!;
			const startOffset = offsetAt(lines, start.line, start.column);
			const endOffset = offsetAt(lines, end.line, end.column);
			switch (token.type) {
				case 'tag':
				case 'call':
				case 'interpolation':
					head = startOffset;
					ends.set(head, endOffset);
					break;
				case 'class':
				case 'id':
					if (head === -1) {
						head = startOffset;
					}
					ends.set(head, endOffset);
					break;
				case 'attribute':
					ends.set(startOffset, endOffset);
					ends.set(head, endOffset);
					break;
				case 'start-attributes':
				case 'end-attributes':
				case '&attributes':
				case 'dot':
				case 'slash':
					ends.set(head, endOffset);
					break;
				case 'text':
				case 'text-html':
					ends.set(startOffset, endOffset);
					head = -1;
					break;
				case 'mixin':
					hasMixins = true;
					ends.set(startOffset, endOffset);
					head = -1;
					break;
				default:
					head = -1;
			}
		}

		let ast: Block;
		try {
			ast = parse(tokens) as Block;
		}
		catch (thrown) {
			const parseError = toCompileError(source, lines, thrown, source.length);
			error ??= parseError;
			emptyLineAt(source, lines, emptied, parseError.offset);
			continue;
		}

		const written: Emitter = { source, lines, ends, pieces: [], runs: undefined };
		const runs: Runs = {
			definitionEnds: new Map(),
			mixins: new Map(),
			calls: [],
			called: new Set(),
			replaced: new Set(),
			repeats: { count: 0, leftOut: undefined },
		};
		if (hasMixins) {
			collectDefinitions(written, ast.nodes, runs);
		}
		const emitter: Emitter = { ...written, pieces: [], runs };
		emitNodes(emitter, ast.nodes);
		const pieces = hasMixins ? withUncalled(emitter, runs) : emitter.pieces as Piece[];
		const { leftOut } = runs.repeats;
		if (leftOut) {
			const message = `The mixins repeat more than ${maxRepeats} calls and blocks. Those beyond are left out.`;
			error ??= toCompileError(source, lines, { ...leftOut, code: 'MUGGLE_PUG:MIXIN_REPEATS', msg: message }, 0);
		}
		return { source, ast, ends, pieces, error };
	}
}

/**
 * The HTML of a template that `compile` has parsed, for what is about the pug code itself, such as its links or its
 * symbols: as `pieces`, but with a mixin where it is defined and the block of a call where the call is. So each range
 * is there once, in the order of the template, however often a mixin is called.
 */
export function piecesAsWritten({ source, ast, ends }: Template): Piece[] {
	const pieces: Piece[] = [];
	emitNodes({ source, lines: scanLines(source), ends, pieces, runs: undefined }, ast.nodes);
	return pieces;
}

function collectDefinitions(written: Emitter, nodes: Node[], runs: Runs) {
	for (const node of nodes) {
		if (node.type === 'Mixin' && !node.call) {
			runs.definitionEnds.set(node, emitNode({ ...written, pieces: [] }, node));
			if (!runs.mixins.has(node.name)) {
				runs.mixins.set(node.name, node);
			}
		}
		collectDefinitions(written, childNodes(node), runs);
	}
}

/** The pieces of `emitter`, with the markup of each definition that no emitted call runs in the place of it. */
function withUncalled(emitter: Emitter, runs: Runs) {
	const uncalled = new Map<Mixin, Emitter['pieces']>();
	for (const mixin of runs.definitionEnds.keys()) {
		if (!runs.called.has(mixin)) {
			// what one definition replaces may be left out of the HTML, when a later one calls it
			const calls = [{ call: mixin, mixin, end: -1, placed: true }];
			const own: Emitter = { ...emitter, pieces: [], runs: { ...runs, calls, replaced: new Set() } };
			emitNodes(own, mixin.block!.nodes);
			uncalled.set(mixin, own.pieces);
		}
	}
	const pieces: Piece[] = [];
	place(emitter.pieces);
	return pieces;

	function place(from: Emitter['pieces']) {
		for (const piece of from) {
			if (typeof piece === 'string' || !('type' in piece)) {
				pieces.push(piece);
			}
			else if (!runs.called.has(piece)) {
				const own = uncalled.get(piece);
				uncalled.delete(piece);
				place(own ?? []);
			}
		}
	}
}

function scanLines(source: string): Lines {
	const lines: Lines = { starts: [], ends: [], indents: [] };
	let start = source.charCodeAt(0) === 0xFEFF ? 1 : 0;
	let indent = -1;
	for (let i = start; i <= source.length; i++) {
		const char = source.charCodeAt(i);
		if (indent === -1 && char !== 32 && char !== 9) {
			indent = i - start;
		}
		if (char === 10 || char === 13 || i === source.length) {
			lines.starts.push(start);
			lines.ends.push(i);
			lines.indents.push(indent);
			if (char === 13 && source.charCodeAt(i + 1) === 10) {
				i++;
			}
			start = i + 1;
			indent = -1;
		}
	}
	return lines;
}

/**
 * The error that pug throws, with its column in the template if it is in the input that is given to pug without
 * `shifts`. An error without a position, of a bug of pug, is at `at`.
 */
function toCompileError(source: string, lines: Lines, thrown: unknown, at: number, shifts?: number[]): CompileError {
	const pugError = thrown as Partial<PugError> | null;
	let offset = at;
	if (typeof pugError?.line === 'number' && typeof pugError.column === 'number') {
		offset = offsetAt(lines, pugError.line, pugError.column + (shifts?.[pugError.line - 1] ?? 0));
	}
	offset = Math.min(offset, source.length);
	let line = 0;
	while (line + 1 < lines.starts.length && lines.starts[line + 1]! <= offset) {
		line++;
	}
	return {
		code: typeof pugError?.code === 'string' ? pugError.code : (thrown as Error).name,
		message: typeof pugError?.msg === 'string' ? pugError.msg : (thrown as Error).message,
		offset,
		line,
		column: offset - lines.starts[line]!,
	};
}

/** The offset of a 1-based line and column of pug. */
function offsetAt(lines: Lines, line: number, column: number) {
	return lines.starts[Math.min(line, lines.starts.length) - 1]! + column - 1;
}

/**
 * Empties the line where pug failed at `offset`: the first line not empty at or after it, or, when only whitespace
 * follows, the last one before it. pug accepts a template of empty lines, so it accepts what is left in the end.
 */
function emptyLineAt(source: string, lines: Lines, emptied: Uint8Array, offset: number) {
	let line = 0;
	while (line + 1 < lines.starts.length && lines.starts[line + 1]! <= offset) {
		line++;
	}
	for (let i = line; i < lines.starts.length; i++) {
		if (!emptied[i] && (i > line || hasCode(source, offset, lines.ends[i]!))) {
			emptied[i] = 1;
			return;
		}
	}
	for (let i = line; i >= 0; i--) {
		if (!emptied[i]) {
			emptied[i] = 1;
			return;
		}
	}
}

function hasCode(source: string, from: number, to: number) {
	for (let i = from; i < to; i++) {
		const char = source.charCodeAt(i);
		if (char !== 32 && char !== 9) {
			return true;
		}
	}
	return false;
}

function emitNodes(emitter: Emitter, nodes: Node[]) {
	let end = -1;
	for (const node of nodes) {
		end = Math.max(end, emitNode(emitter, node));
	}
	return end;
}

/** Emits the HTML of `node`, and returns the end of its source text, or -1 if it has no HTML. */
function emitNode(emitter: Emitter, node: Node): number {
	switch (node.type) {
		case 'Tag':
			return emitTag(emitter, node);
		case 'Text':
			return emitText(emitter, node);
		case 'Comment':
		case 'BlockComment':
			return emitComment(emitter, node);
		case 'Mixin':
		case 'MixinBlock':
			return emitter.runs ? emitRun(emitter, emitter.runs, node) : emitWritten(emitter, node);
		default:
			return emitNodes(emitter, childNodes(node));
	}
}

/** The nodes inside `node`, of every branch. */
function childNodes(node: Node): Node[] {
	switch (node.type) {
		case 'Block':
		case 'NamedBlock':
			return node.nodes;
		case 'Conditional':
			return node.alternate ? [node.consequent, node.alternate] : [node.consequent];
		case 'Each':
			return node.alternate ? [node.block, node.alternate] : [node.block];
		case 'Tag':
		case 'InterpolatedTag':
		case 'BlockComment':
		case 'Case':
		case 'EachOf':
		case 'While':
		case 'When':
		case 'Code':
		case 'Mixin':
			return node.block ? node.block.nodes : [];
		case 'Text':
		case 'Comment':
		case 'Doctype':
		case 'MixinBlock':
		case 'YieldBlock':
		case 'Include':
		case 'RawInclude':
		case 'Extends':
		case 'Filter':
			return [];
	}
}

/** Emits the markup of a definition, or of the block of a call, where it is written. */
function emitWritten(emitter: Emitter, node: Mixin | MixinBlock) {
	if (node.type === 'MixinBlock') {
		return -1;
	}
	const end = endAt(emitter, offsetAt(emitter.lines, node.line, node.column));
	return Math.max(end, emitNodes(emitter, childNodes(node)));
}

/** Emits what a call or `block` stands for, or a definition as itself. */
function emitRun(emitter: Emitter, runs: Runs, node: Mixin | MixinBlock) {
	if (node.type === 'MixinBlock') {
		emitMixinBlock(emitter, runs, node);
		return -1;
	}
	if (node.call) {
		return emitCall(emitter, runs, node);
	}
	runs.mixins.set(node.name, node);
	emitter.pieces.push(node);
	return runs.definitionEnds.get(node)!;
}

/**
 * Emits the markup of the mixin that `call` runs, and returns the end of the source text of the call. A call of a
 * mixin that is not in the template, or that is being emitted, has only the markup of its own block.
 */
function emitCall(emitter: Emitter, runs: Runs, call: Mixin) {
	const mixin = runs.mixins.get(call.name);
	if (!mixin || runs.calls.some(outer => outer.mixin === mixin) || !canReplace(runs, call)) {
		return emitWritten(emitter, call);
	}
	runs.called.add(mixin);
	const end = endAt(emitter, offsetAt(emitter.lines, call.line, call.column));
	const inner: Call = { call, mixin, end, placed: false };
	runs.calls.push(inner);
	emitNodes(emitter, mixin.block!.nodes);
	runs.calls.pop();
	// pug drops a block that the mixin does not use, but it is markup of the template, as the one of an unknown mixin
	return inner.placed ? inner.end : emitWritten(emitter, call);
}

/** Emits the block of the innermost call, which is part of what is around that call. */
function emitMixinBlock(emitter: Emitter, runs: Runs, node: MixinBlock) {
	const inner = runs.calls.pop();
	if (inner) {
		if (inner.call.call && canReplace(runs, node)) {
			inner.placed = true;
			inner.end = Math.max(inner.end, emitNodes(emitter, childNodes(inner.call)));
		}
		runs.calls.push(inner);
	}
}

/** Whether a call or `block` can be replaced by what it stands for: the first time always, see `maxRepeats`. */
function canReplace({ replaced, repeats }: Runs, node: Mixin | MixinBlock) {
	if (replaced.has(node)) {
		if (repeats.count === maxRepeats) {
			repeats.leftOut ??= node;
			return false;
		}
		repeats.count++;
		return true;
	}
	replaced.add(node);
	return true;
}

/** Emits an element, closed by `/>` without content, so that a void element needs no end tag. */
function emitTag(emitter: Emitter, tag: Tag) {
	const { pieces, lines } = emitter;
	const start = offsetAt(lines, tag.line, tag.column);
	const headEnd = endAt(emitter, start);
	pieces.push({ start, end: start, text: '<' });
	const at = emitAttributes(emitter, tag.attrs, emitTagName(emitter, tag.name, start));
	gap(emitter, at, headEnd);
	if (!tag.block.nodes.length) {
		pieces.push({ start: headEnd, end: headEnd, text: '/>' });
		return headEnd;
	}
	pieces.push({ start: headEnd, end: headEnd, text: '>' });
	const end = Math.max(headEnd, emitNodes(emitter, tag.block.nodes));
	// stands for no range, which a tool would edit or show twice, as the name or an empty range at the end, and then
	// the end as an empty range
	pieces.push(`</${tag.name}>`, { start: end, end });
	return end;
}

/** Emits the name of a tag that starts at `start`, and returns where the name ends: `start` for an implicit `div`. */
function emitTagName(emitter: Emitter, name: string, start: number) {
	if (emitter.source.startsWith(name, start)) {
		keep(emitter, start, start + name.length);
		return start + name.length;
	}
	emitter.pieces.push({ start, end: start, text: name });
	return start;
}

/**
 * Emits the attributes of a tag, from `at`, the end of what is emitted before them, and returns the end of the last.
 * A class or id literal, such as `.a` or `#b`, is an attribute whose quoted value is the name after its `.` or `#`.
 */
function emitAttributes(emitter: Emitter, attrs: Attribute[], at: number) {
	const { source, pieces, lines } = emitter;
	for (const attr of attrs) {
		const start = offsetAt(lines, attr.line, attr.column);
		gap(emitter, at, start);
		const first = source[start];
		if (attr.name === 'class' && first === '.' || attr.name === 'id' && first === '#') {
			at = start + (attr.val as string).length - 1;
			// the name and the opening quote both stand for the `.` or `#`
			pieces.push({ start, end: start, text: ' ' });
			pieces.push({ start, end: start + 1, text: attr.name });
			pieces.push({ start, end: start, text: '=' });
			pieces.push({ start, end: start + 1, text: '"' });
			keep(emitter, start + 1, at);
			pieces.push({ start: at, end: at, text: '"' });
		}
		else {
			at = emitAttribute(emitter, attr, start);
		}
	}
	return at;
}

/** Emits an attribute of an attribute list, with its name unquoted and the `!` of `!=` left out. */
function emitAttribute(emitter: Emitter, attr: Attribute, start: number) {
	const { source } = emitter;
	let nameEnd = start + attr.name.length;
	if (source.startsWith(attr.name, start)) {
		keep(emitter, start, nameEnd);
	}
	else {
		nameEnd += 2;
		gap(emitter, start, start + 1);
		keep(emitter, start + 1, nameEnd - 1);
		gap(emitter, nameEnd - 1, nameEnd);
	}
	if (attr.val === true) {
		return nameEnd;
	}
	const end = endAt(emitter, start);
	const equals = source.indexOf('=', nameEnd);
	let valueStart = equals + 1;
	while (isSpace(source.charCodeAt(valueStart))) {
		valueStart++;
	}
	gap(emitter, nameEnd, equals);
	keep(emitter, equals, valueStart);
	emitValue(emitter, valueStart, end);
	return end;
}

/**
 * Emits the JavaScript code of an attribute value as it is. A single string or template literal is an HTML value in
 * quotes that it has not in it: its own, or else `"`, or else `'`; with both in it, its `"` are `'`. So an HTML
 * parser reads the value to its end, as one value. The `\` of a line continuation in it is a space, so that the value
 * as an expression of Vue has no invalid char.
 */
function emitValue(emitter: Emitter, start: number, end: number) {
	const { source, pieces } = emitter;
	const quote = source[start]!;
	if ((quote !== '"' && quote !== "'" && quote !== '`') || end - start < 2 || source[end - 1] !== quote) {
		keep(emitter, start, end);
		return;
	}
	let hasDouble = false;
	let hasSingle = false;
	for (let i = start + 1; i < end - 1; i++) {
		const char = source[i];
		if (char === '\\') {
			hasDouble ||= source[i + 1] === '"';
			hasSingle ||= source[i + 1] === "'";
			i++;
		}
		else if (char === quote) {
			keep(emitter, start, end);
			return;
		}
		else {
			hasDouble ||= char === '"';
			hasSingle ||= char === "'";
		}
	}
	const htmlQuote = quote === '"' && !hasDouble || quote === "'" && !hasSingle
		? quote
		: hasDouble && !hasSingle
		? "'"
		: '"';
	put(emitter, start, start + 1, htmlQuote);
	let kept = start + 1;
	for (let i = start + 1; i < end - 1; i++) {
		const continues = source[i] === '\\' && (source[i + 1] === '\n' || source[i + 1] === '\r');
		if (source[i] === htmlQuote || continues) {
			keep(emitter, kept, i);
			pieces.push({ start: i, end: i + 1, text: continues ? ' ' : "'" });
			kept = i + 1;
		}
	}
	keep(emitter, kept, end - 1);
	put(emitter, end - 1, end, htmlQuote);
}

function emitText(emitter: Emitter, text: Text) {
	const { lines } = emitter;
	if (text.val === '') {
		return -1;
	}
	if (text.val === '\n') {
		// pug's line break between two lines of text, at the start of the second
		keep(emitter, lines.ends[text.line - 2]!, lines.starts[text.line - 1]!);
		return -1;
	}
	const start = offsetAt(lines, text.line, text.column);
	const end = endAt(emitter, start);
	keep(emitter, start, end);
	return end;
}

/** Emits a comment, `//-` too, for the directive comments of Vue, such as `@vue-ignore`. */
function emitComment(emitter: Emitter, comment: Comment | BlockComment) {
	const { pieces } = emitter;
	const start = offsetAt(emitter.lines, comment.line, comment.column);
	const valStart = start + (comment.buffer ? 2 : 3);
	pieces.push({ start, end: valStart, text: '<!--' });
	let end = valStart + comment.val.length;
	keep(emitter, valStart, end);
	if (comment.type === 'BlockComment') {
		end = Math.max(end, emitNodes(emitter, comment.block.nodes));
	}
	pieces.push({ start: end, end, text: '-->' });
	return end;
}

function endAt(emitter: Emitter, start: number) {
	const end = emitter.ends.get(start);
	if (end === undefined) {
		throw new Error(`No token of pug starts at ${start}.`);
	}
	return end;
}

/** Emits `text` for `start`..`end`, as kept text if it is the template text there. */
function put(emitter: Emitter, start: number, end: number, text: string) {
	if (end - start === text.length && emitter.source.startsWith(text, start)) {
		keep(emitter, start, end);
	}
	else {
		emitter.pieces.push({ start, end, text });
	}
}

/** Emits the template text of `start`..`end`, as part of the previous piece if that keeps the text before it. */
function keep({ pieces }: Emitter, start: number, end: number) {
	if (start === end) {
		return;
	}
	const last = pieces[pieces.length - 1];
	if (typeof last === 'object' && !('type' in last) && last.text === undefined && last.end === start) {
		last.end = end;
	}
	else {
		pieces.push({ start, end });
	}
}

/** Emits the template text of `start`..`end` between parts of a tag, with its chars that are not whitespace as spaces. */
function gap(emitter: Emitter, start: number, end: number) {
	const { source } = emitter;
	while (start < end) {
		const space = isSpace(source.charCodeAt(start));
		let to = start + 1;
		while (to < end && isSpace(source.charCodeAt(to)) === space) {
			to++;
		}
		if (space) {
			keep(emitter, start, to);
		}
		else {
			emitter.pieces.push({ start, end: to, text: ' '.repeat(to - start) });
		}
		start = to;
	}
}

function isSpace(char: number) {
	return char === 32 || char === 9 || char === 10 || char === 13 || char === 12;
}
