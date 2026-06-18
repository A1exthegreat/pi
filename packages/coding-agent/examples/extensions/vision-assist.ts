/**
 * Vision Assist Extension
 *
 * Provides vision assistance tools and automatic image preprocessing for pi.
 * Decouples the vision preprocessing functionality from the core agent into
 * an independently developable and testable extension.
 *
 * Features:
 * - describe_image tool: LLM can call to get text descriptions of images
 * - context event hook: automatically preprocesses images for non-vision models
 *
 * Configuration via environment variables:
 *   PI_VISION_MODEL=provider/modelId  (e.g., PI_VISION_MODEL=google/gemini-2.5-flash)
 *   If not set, auto-detects available vision-capable models from modelRegistry.
 */

import { readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
	type Api,
	completeSimple,
	type ImageContent,
	type Message,
	type Model,
	shortHash,
	type TextContent,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { resizeImage } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// ============================================================================
// Vision Model Configuration
// ============================================================================

const VISION_SYSTEM_PROMPT = `You are an image description assistant for a coding agent. Describe the image concisely and accurately, focusing on:
- Text content (code, error messages, UI labels, file paths) — transcribe verbatim
- Layout and structure (diagrams, screenshots, UI layouts)
- Relevant visual details (colors, highlights, annotations)

Be precise and technical. Output only the description, no preamble.`;

const MAX_CACHE_SIZE = 100;

/** Parse PI_VISION_MODEL env var (format: "provider/modelId") */
function parseVisionModelEnv(): { provider: string; modelId: string } | undefined {
	const env = process.env.PI_VISION_MODEL?.trim();
	if (!env) return undefined;
	const slashIndex = env.indexOf("/");
	if (slashIndex <= 0 || slashIndex >= env.length - 1) return undefined;
	return {
		provider: env.slice(0, slashIndex),
		modelId: env.slice(slashIndex + 1),
	};
}

// ============================================================================
// In-Memory Cache
// ============================================================================

class DescriptionCache {
	private cache = new Map<string, string>();

	get(imageData: string): string | undefined {
		return this.cache.get(shortHash(imageData));
	}

	set(imageData: string, description: string): void {
		if (this.cache.size >= MAX_CACHE_SIZE) {
			const firstKey = this.cache.keys().next().value;
			if (firstKey !== undefined) this.cache.delete(firstKey);
		}
		this.cache.set(shortHash(imageData), description);
	}

	get size(): number {
		return this.cache.size;
	}
}

// ============================================================================
// Vision Model Resolution
// ============================================================================

interface VisionModelRef {
	model: Model<Api>;
	apiKey: string;
	headers?: Record<string, string>;
}

async function resolveVisionModel(modelRegistry: ModelRegistry): Promise<VisionModelRef | null> {
	// 1. Check environment variable
	const envConfig = parseVisionModelEnv();
	if (envConfig) {
		const model = modelRegistry.find(envConfig.provider, envConfig.modelId);
		if (model?.input.includes("image")) {
			const auth = await modelRegistry.getApiKeyAndHeaders(model);
			if (auth.ok && auth.apiKey) {
				return { model, apiKey: auth.apiKey, headers: auth.headers };
			}
		}
	}

	// 2. Auto-detect: find first available model with image support
	const allModels = modelRegistry.getAll();
	for (const model of allModels) {
		if (!model.input.includes("image")) continue;
		const auth = await modelRegistry.getApiKeyAndHeaders(model);
		if (auth.ok && auth.apiKey) {
			return { model, apiKey: auth.apiKey, headers: auth.headers };
		}
	}

	return null;
}

// ============================================================================
// Image Description
// ============================================================================

async function describeImage(
	image: ImageContent,
	visionModel: Model<Api>,
	apiKey: string,
	headers: Record<string, string> | undefined,
	signal: AbortSignal | undefined,
	message?: string,
): Promise<string> {
	const promptText = message?.trim() || "Describe this image:";
	const result = await completeSimple(
		visionModel,
		{
			systemPrompt: VISION_SYSTEM_PROMPT,
			messages: [
				{
					role: "user",
					content: [{ type: "text", text: promptText }, image],
					timestamp: Date.now(),
				},
			],
		},
		{
			apiKey,
			headers,
			signal,
			maxTokens: 1024,
		},
	);

	const textBlock = result.content.find((b): b is TextContent => b.type === "text");
	if (!textBlock?.text) {
		throw new Error("Vision model returned no text content");
	}
	return textBlock.text.trim();
}

// ============================================================================
// Image Reading from File
// ============================================================================

async function readImageFromPath(filePath: string, cwd: string): Promise<ImageContent> {
	const resolvedPath = isAbsolute(filePath) ? filePath : `${cwd}/${filePath}`;
	const stat = statSync(resolvedPath);
	if (!stat.isFile()) {
		throw new Error(`Not a file: ${resolvedPath}`);
	}

	const data = readFileSync(resolvedPath);

	// Detect mime type from extension
	const ext = resolvedPath.split(".").pop()?.toLowerCase();
	const mimeMap: Record<string, string> = {
		png: "image/png",
		jpg: "image/jpeg",
		jpeg: "image/jpeg",
		gif: "image/gif",
		webp: "image/webp",
		bmp: "image/bmp",
		svg: "image/svg+xml",
		tiff: "image/tiff",
		ico: "image/x-icon",
	};
	const mimeType = mimeMap[ext ?? ""] ?? "image/png";

	// Compress/resize image to stay within model limits
	const resized = await resizeImage(data, mimeType);
	if (resized) {
		return {
			type: "image",
			data: resized.data,
			mimeType: resized.mimeType,
		};
	}

	// Fallback to original if resize fails
	return {
		type: "image",
		data: data.toString("base64"),
		mimeType,
	};
}

// ============================================================================
// Context Preprocessing
// ============================================================================

interface ImageLocation {
	messageIndex: number;
	contentIndex: number;
	image: ImageContent;
}

/**
 * Collect image locations from agent messages (AgentMessage[]).
 * Uses a broad type cast and runtime role checks to handle custom message types.
 */
function collectImageLocationsFromAgent(messages: unknown[]): ImageLocation[] {
	const locations: ImageLocation[] = [];
	for (let mi = 0; mi < messages.length; mi++) {
		const msg = messages[mi] as Message;
		if (!msg || !(msg.role === "user" || msg.role === "toolResult")) continue;
		if (typeof msg.content === "string") continue;
		for (let ci = 0; ci < msg.content.length; ci++) {
			const block = msg.content[ci];
			if (block.type !== "image") continue;
			locations.push({ messageIndex: mi, contentIndex: ci, image: block });
		}
	}
	return locations;
}

/**
 * Safely replace image blocks with text in a message content array.
 */
function replaceImageWithText(content: unknown[], index: number, text: string): (ImageContent | TextContent)[] {
	const newContent = [...content] as (ImageContent | TextContent)[];
	newContent[index] = { type: "text", text };
	return newContent;
}

// ============================================================================
// Extension
// ============================================================================

export default function visionAssistExtension(pi: ExtensionAPI) {
	const cache = new DescriptionCache();

	// =========================================================================
	// describe_image Tool
	// =========================================================================

	pi.registerTool({
		name: "describe_image",
		label: "Describe Image",
		description:
			"Describe an image using a vision-capable AI model. Use this tool when you need to analyze screenshots, diagrams, UI mockups, photos, or any other image content. Provide either a file path to an image or base64-encoded image data. Optionally provide a message to ask a specific question about the image. Returns a detailed text description suitable for further analysis.",
		promptSnippet: "Describe an image using a vision model (file path or base64 data)",
		promptGuidelines: [
			"Use describe_image when the user asks you to analyze screenshot content, diagrams, or images.",
			"Use describe_image when you encounter image content you cannot process natively.",
		],
		parameters: Type.Object({
			file_path: Type.Optional(
				Type.String({ description: "Path to the image file to describe (supports png, jpg, gif, webp, bmp, svg)" }),
			),
			image_data: Type.Optional(
				Type.String({ description: "Base64-encoded image data (required if file_path not provided)" }),
			),
			mime_type: Type.Optional(
				Type.String({
					description:
						"MIME type of the image_data (e.g., image/png, image/jpeg). Required if image_data is provided.",
				}),
			),
			message: Type.Optional(
				Type.String({
					description: "Optional question or instruction about the image to guide the description.",
				}),
			),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			// Resolve image content
			let image: ImageContent;

			if (params.file_path) {
				image = await readImageFromPath(params.file_path, ctx.cwd);
			} else if (params.image_data) {
				image = {
					type: "image",
					data: params.image_data,
					mimeType: params.mime_type ?? "image/png",
				};
			} else {
				return {
					content: [
						{
							type: "text",
							text: "Either file_path or image_data must be provided.",
						},
					],
					details: {},
					isError: true,
				};
			}

			// Check cache
			const cached = cache.get(image.data);
			if (cached) {
				return {
					content: [{ type: "text", text: `[Image description: ${cached}]` }],
					details: { cached: true },
				};
			}

			// Resolve vision model
			const visionRef = await resolveVisionModel(ctx.modelRegistry);
			if (!visionRef) {
				return {
					content: [
						{
							type: "text",
							text:
								"No vision-capable model available with a configured API key.\n" +
								"Set PI_VISION_MODEL=provider/modelId to specify one (e.g., PI_VISION_MODEL=google/gemini-2.5-flash).\n" +
								"Or configure an API key for a vision-capable model (Anthropic, Google, OpenAI) via auth.json.",
						},
					],
					details: {},
					isError: true,
				};
			}

			// Describe
			const description = await describeImage(
				image,
				visionRef.model,
				visionRef.apiKey,
				visionRef.headers,
				signal,
				params.message,
			);

			// Cache result (skip cache when message is present, as message affects description)
			if (!params.message) {
				cache.set(image.data, description);
			}

			return {
				content: [{ type: "text", text: `[Image description: ${description}]` }],
				details: { description },
			};
		},
	});

	// =========================================================================
	// Context Event: Auto-preprocessing for non-vision models
	// =========================================================================

	pi.on("context", async (event, ctx) => {
		// Skip if current model supports images natively
		if (ctx.model?.input.includes("image")) return;

		// Collect image locations from agent messages
		const locations = collectImageLocationsFromAgent(event.messages);
		if (locations.length === 0) return;

		// Check for cached results
		const uncached = locations.filter((loc) => !cache.get(loc.image.data));

		// If everything is cached, skip model call
		if (uncached.length === 0 && locations.length > 0) {
			const messages = [...event.messages];
			for (const loc of locations) {
				const description = cache.get(loc.image.data)!;
				const msg = messages[loc.messageIndex] as Message;
				if ((msg.role === "user" || msg.role === "toolResult") && Array.isArray(msg.content)) {
					messages[loc.messageIndex] = {
						...msg,
						content: replaceImageWithText(msg.content, loc.contentIndex, `[Image description: ${description}]`),
					};
				}
			}
			return { messages };
		}

		// Resolve vision model
		const visionRef = await resolveVisionModel(ctx.modelRegistry);
		if (!visionRef) {
			// No vision model available — leave images as-is
			// The LLM may still be able to use the describe_image tool
			return;
		}

		// Compress images before sending to vision model
		const compressedImages = await Promise.all(
			uncached.map(async (loc) => {
				const buffer = Buffer.from(loc.image.data, "base64");
				const resized = await resizeImage(buffer, loc.image.mimeType);
				if (resized) {
					return {
						...loc,
						image: { type: "image" as const, data: resized.data, mimeType: resized.mimeType },
					};
				}
				return loc;
			}),
		);

		// Describe uncached images in parallel
		const results = await Promise.allSettled(
			compressedImages.map((loc) =>
				describeImage(loc.image, visionRef.model, visionRef.apiKey, visionRef.headers, ctx.signal),
			),
		);

		// Cache results and build replacement map
		const replacementMap = new Map<number, string>();
		for (const loc of locations) {
			const cached = cache.get(loc.image.data);
			if (cached) {
				replacementMap.set(locations.indexOf(loc), cached);
				continue;
			}

			const uncachedIndex = compressedImages.indexOf(loc);
			const result = results[uncachedIndex];

			if (result.status === "fulfilled") {
				cache.set(loc.image.data, result.value);
				replacementMap.set(locations.indexOf(loc), result.value);
			} else {
				const errMsg = result.reason instanceof Error ? result.reason.message : "unknown error";
				replacementMap.set(locations.indexOf(loc), `(image description failed: ${errMsg})`);
			}
		}

		// Apply replacements
		const messages = [...event.messages];
		for (const loc of locations) {
			const description = replacementMap.get(locations.indexOf(loc));
			if (!description) continue;

			const msg = messages[loc.messageIndex] as Message;
			if ((msg.role === "user" || msg.role === "toolResult") && Array.isArray(msg.content)) {
				messages[loc.messageIndex] = {
					...msg,
					content: replaceImageWithText(msg.content, loc.contentIndex, `[Image description: ${description}]`),
				};
			}
		}

		return { messages };
	});

	// =========================================================================
	// Session Start: Report vision model status
	// =========================================================================

	pi.on("session_start", async (_event, ctx) => {
		const visionRef = await resolveVisionModel(ctx.modelRegistry);
		if (visionRef) {
			ctx.ui.setStatus("vision", `vision: ${visionRef.model.provider}/${visionRef.model.id}`);
		}
	});
}
