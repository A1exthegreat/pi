/**
 * Minimal protobuf codec for Feishu long-connection frames.
 *
 * Feishu's WebSocket long-connection protocol uses a protobuf binary frame
 * format (the `pbbp2.Frame` message) rather than JSON text frames. This
 * module hand-rolls the encode/decode for that single message type, avoiding
 * a protobuf runtime dependency.
 *
 * Proto definition (reconstructed from the official lark-oapi SDK):
 *
 *   message Header  { required string key = 1; required string value = 2; }
 *   message Frame   {
 *     required uint64 SeqID = 1;
 *     required uint64 LogID = 2;
 *     required int32  service = 3;
 *     required int32  method  = 4;   // 0 = CONTROL, 1 = DATA
 *     repeated Header headers = 5;
 *     optional string payload_encoding = 6;
 *     optional string payload_type = 7;
 *     optional bytes  payload = 8;
 *     optional string LogIDNew = 9;
 *   }
 */

// ── Types ────────────────────────────────────────────────────────────────

export const FRAME_CONTROL = 0;
export const FRAME_DATA = 1;

export const MSG_EVENT = "event";
export const MSG_CARD = "card";
export const MSG_PING = "ping";
export const MSG_PONG = "pong";

export const HDR_TYPE = "type";
export const HDR_MESSAGE_ID = "message_id";
export const HDR_SUM = "sum";
export const HDR_SEQ = "seq";
export const HDR_TRACE_ID = "trace_id";
export const HDR_BIZ_RT = "biz_rt";

export interface ProtoHeader {
	key: string;
	value: string;
}

export interface ProtoFrame {
	seqId: bigint;
	logId: bigint;
	service: number;
	method: number;
	headers: ProtoHeader[];
	payloadEncoding?: string;
	payloadType?: string;
	payload?: Buffer;
	logIdNew?: string;
}

// ── Varint ───────────────────────────────────────────────────────────────

function encodeVarint(value: bigint): Buffer {
	const bytes: number[] = [];
	let v = value;
	while (v > 0x7fn) {
		bytes.push((Number(v & 0x7fn) | 0x80) & 0xff);
		v >>= 7n;
	}
	bytes.push(Number(v) & 0xff);
	return Buffer.from(bytes);
}

function decodeVarint(buf: Buffer, offset: number): [bigint, number] {
	let result = 0n;
	let shift = 0n;
	let pos = offset;
	while (pos < buf.length) {
		const byte = buf[pos];
		result |= BigInt(byte & 0x7f) << shift;
		pos++;
		if ((byte & 0x80) === 0) break;
		shift += 7n;
	}
	return [result, pos];
}

// ── Header ───────────────────────────────────────────────────────────────

function encodeHeader(header: ProtoHeader): Buffer {
	const key = Buffer.from(header.key, "utf-8");
	const value = Buffer.from(header.value, "utf-8");
	return Buffer.concat([
		Buffer.from([0x0a]),
		encodeVarint(BigInt(key.length)),
		key, // field 1: key
		Buffer.from([0x12]),
		encodeVarint(BigInt(value.length)),
		value, // field 2: value
	]);
}

function decodeHeader(buf: Buffer): ProtoHeader {
	const header: ProtoHeader = { key: "", value: "" };
	let offset = 0;
	while (offset < buf.length) {
		const [tag, tagEnd] = decodeVarint(buf, offset);
		offset = tagEnd;
		const fieldNumber = Number(tag >> 3n);
		const wireType = Number(tag & 0x7n);
		if (wireType !== 2) break; // only length-delimited expected
		const [length, lenEnd] = decodeVarint(buf, offset);
		offset = lenEnd;
		const data = buf.subarray(offset, offset + Number(length));
		offset += Number(length);
		if (fieldNumber === 1) header.key = data.toString("utf-8");
		else if (fieldNumber === 2) header.value = data.toString("utf-8");
	}
	return header;
}

// ── Frame ────────────────────────────────────────────────────────────────

export function encodeFrame(frame: ProtoFrame): Buffer {
	const parts: Buffer[] = [];

	// Field 1: SeqID (varint)
	parts.push(Buffer.from([0x08]), encodeVarint(frame.seqId));
	// Field 2: LogID (varint)
	parts.push(Buffer.from([0x10]), encodeVarint(frame.logId));
	// Field 3: service (varint)
	parts.push(Buffer.from([0x18]), encodeVarint(BigInt(frame.service)));
	// Field 4: method (varint)
	parts.push(Buffer.from([0x20]), encodeVarint(BigInt(frame.method)));

	// Field 5: headers (repeated, length-delimited)
	for (const header of frame.headers) {
		const encoded = encodeHeader(header);
		parts.push(Buffer.from([0x2a]), encodeVarint(BigInt(encoded.length)), encoded);
	}

	// Field 6: payload_encoding (string)
	if (frame.payloadEncoding !== undefined) {
		const buf = Buffer.from(frame.payloadEncoding, "utf-8");
		parts.push(Buffer.from([0x32]), encodeVarint(BigInt(buf.length)), buf);
	}

	// Field 7: payload_type (string)
	if (frame.payloadType !== undefined) {
		const buf = Buffer.from(frame.payloadType, "utf-8");
		parts.push(Buffer.from([0x3a]), encodeVarint(BigInt(buf.length)), buf);
	}

	// Field 8: payload (bytes)
	if (frame.payload !== undefined) {
		parts.push(Buffer.from([0x42]), encodeVarint(BigInt(frame.payload.length)), frame.payload);
	}

	// Field 9: LogIDNew (string)
	if (frame.logIdNew !== undefined) {
		const buf = Buffer.from(frame.logIdNew, "utf-8");
		parts.push(Buffer.from([0x4a]), encodeVarint(BigInt(buf.length)), buf);
	}

	return Buffer.concat(parts);
}

export function decodeFrame(buf: Buffer): ProtoFrame {
	const frame: ProtoFrame = {
		seqId: 0n,
		logId: 0n,
		service: 0,
		method: 0,
		headers: [],
	};

	let offset = 0;
	while (offset < buf.length) {
		const [tag, tagEnd] = decodeVarint(buf, offset);
		offset = tagEnd;
		const fieldNumber = Number(tag >> 3n);
		const wireType = Number(tag & 0x7n);

		if (wireType === 0) {
			// Varint
			const [value, next] = decodeVarint(buf, offset);
			offset = next;
			switch (fieldNumber) {
				case 1:
					frame.seqId = value;
					break;
				case 2:
					frame.logId = value;
					break;
				case 3:
					frame.service = Number(value);
					break;
				case 4:
					frame.method = Number(value);
					break;
			}
		} else if (wireType === 2) {
			// Length-delimited
			const [length, lenEnd] = decodeVarint(buf, offset);
			offset = lenEnd;
			const data = buf.subarray(offset, offset + Number(length));
			offset += Number(length);
			switch (fieldNumber) {
				case 5:
					frame.headers.push(decodeHeader(data));
					break;
				case 6:
					frame.payloadEncoding = data.toString("utf-8");
					break;
				case 7:
					frame.payloadType = data.toString("utf-8");
					break;
				case 8:
					frame.payload = Buffer.from(data);
					break;
				case 9:
					frame.logIdNew = data.toString("utf-8");
					break;
			}
		} else {
			// Unsupported wire type — stop parsing
			break;
		}
	}

	return frame;
}

// ── Helpers ──────────────────────────────────────────────────────────────

export function headerValue(frame: ProtoFrame, key: string): string | undefined {
	for (const h of frame.headers) {
		if (h.key === key) return h.value;
	}
	return undefined;
}

export function setHeader(frame: ProtoFrame, key: string, value: string): void {
	for (const h of frame.headers) {
		if (h.key === key) {
			h.value = value;
			return;
		}
	}
	frame.headers.push({ key, value });
}

/** Build a PING control frame for the given service id. */
export function buildPingFrame(serviceId: number): ProtoFrame {
	return {
		seqId: 0n,
		logId: 0n,
		service: serviceId,
		method: FRAME_CONTROL,
		headers: [{ key: HDR_TYPE, value: MSG_PING }],
	};
}
