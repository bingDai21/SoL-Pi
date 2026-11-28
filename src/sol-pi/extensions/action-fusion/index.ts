/*
 * SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
 * SPDX-License-Identifier: MIT
 */
/**
 * Action Fusion - fuse a file mutation and its follow-up command into one turn.
 *
 * Base pi rollouts repeatedly showed the same pair of turns: edit or write a
 * file, then run a command to test, build, or start it. This extension replaces
 * the built-in `edit` and `write` tools with versions that take an optional
 * `then_run` object, apply the mutation, run the command, and return one
 * combined observation. The model decision between the two turns disappears.
 *
 * Everything else about `edit` and `write` is inherited from the built-in
 * definitions: their schemas, prompt text, argument shims, and renderers.
 *
 * This standalone version composes only Pi's public tool definitions.
 */

import {
	type BashToolOptions,
	createEditToolDefinition,
	createWriteToolDefinition,
	type EditToolDetails,
	type EditToolOptions,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionFactory,
	type WriteToolOptions,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveToolPath } from "./file-queue.ts";
import { isNestedToolCallId, renderSolPiTool, showSolPiSavings } from "../../tui.ts";
import { createThenRunSchema, runFusedMutation, type ThenRunInput, type ThenRunStatus } from "./then-run.ts";
// ADAPT-PATCH(hashline-fusion): 锚点编辑（pi-hashline-edit）与 then_run 共存。
import { getHashlineEditTemplate, installHashlineCompanionTools, keepThenRun } from "./hashline-bridge.ts";

const EDIT_THEN_RUN_DESCRIPTION =
	"Command to run next on this file after the edit succeeds — e.g. run, build, start/restart, install, or check it; optional timeout in seconds. Skipped if the edit fails; a non-zero exit is reported but keeps the edit.";
const WRITE_THEN_RUN_DESCRIPTION =
	"Command to run next on this file after the write succeeds — e.g. run, build, start/restart, install, or check it; optional timeout in seconds. Skipped if the write fails; a non-zero exit is reported but keeps the write.";

export interface ActionFusionOptions {
	/** Optional programmatic bash overrides, primarily for tests and embedded runtimes. */
	readonly bashOptions?: BashToolOptions;
	/** Overrides for the underlying built-in `edit` tool. */
	readonly editOptions?: EditToolOptions;
	/** Overrides for the underlying built-in `write` tool. */
	readonly writeOptions?: WriteToolOptions;
}

/**
 * Built-in tool definitions capture their cwd in closures, so keep one per
 * working directory instead of rebuilding them on every call and every redraw.
 */
function memoizeByCwd<T>(create: (cwd: string) => T): (cwd: string) => T {
	const cache = new Map<string, T>();
	return (cwd) => {
		const cached = cache.get(cwd);
		if (cached) return cached;
		const created = create(cwd);
		cache.set(cwd, created);
		return created;
	};
}

/**
 * Announce the avoided round-trip only when the command actually succeeded,
 * as reported by the fusion itself, never by matching command output. Calls
 * from a codemode script (`<parent id>/<n>`) save no model round-trip of their
 * own: the script already chains tools inside one model call.
 */
function announceSavings(status: ThenRunStatus, toolCallId: string, ctx: ExtensionContext): void {
	if (status !== "succeeded" || isNestedToolCallId(toolCallId)) return;
	showSolPiSavings(ctx, "Action Fusion", "1 model round-trip avoided");
}

/**
 * Show the savings banner on a fused call unless it *settled* as an error: a
 * failed or skipped command avoided no round-trip. While the command is still
 * streaming (`isPartial`) the banner stays put, so the row height does not flip
 * between two and four lines on every update — pi diffs the row in place and an
 * oscillating height is what turns one banner into a wall of them.
 */
function showsSavingsBanner(
	thenRun: unknown,
	context: { readonly isError?: boolean; readonly isPartial?: boolean },
): boolean {
	return Boolean(thenRun) && !(context.isError && !context.isPartial);
}

export function createActionFusionExtension(options: ActionFusionOptions = {}): ExtensionFactory {
	// hashline 在时有锚点语义，没有时回落 Pi 内置 edit；显式 editOptions 仍以调用方为准。
	const baseEdit = memoizeByCwd((cwd: string) => {
		if (options.editOptions) return createEditToolDefinition(cwd, options.editOptions);
		return getHashlineEditTemplate() ?? createEditToolDefinition(cwd);
	});
	const baseWrite = memoizeByCwd((cwd: string) => createWriteToolDefinition(cwd, options.writeOptions));

	return (pi: ExtensionAPI) => {
		// 必须在 baseEdit() 之前：模板解析依赖截获到的 hashline edit 定义。
		installHashlineCompanionTools(pi);
		const editTemplate = baseEdit(process.cwd());
		const writeTemplate = baseWrite(process.cwd());

		const editParameters = Type.Object({
			...editTemplate.parameters.properties,
			then_run: createThenRunSchema(EDIT_THEN_RUN_DESCRIPTION),
		});
		const writeParameters = Type.Object({
			...writeTemplate.parameters.properties,
			then_run: createThenRunSchema(WRITE_THEN_RUN_DESCRIPTION),
		});

		pi.registerTool<typeof editParameters, EditToolDetails | undefined>({
			...editTemplate,
			parameters: editParameters,
			// ADAPT-PATCH(hashline-fusion): hashline 只归一化 path/edits，then_run 要在这层之外活下来。
			prepareArguments: keepThenRun(editTemplate.prepareArguments),
			async execute(toolCallId, input, signal, onUpdate, ctx) {
				const { then_run, ...editInput } = input as typeof input & { then_run?: ThenRunInput };
				const { result, status } = await runFusedMutation({
					toolCallId,
					absolutePath: resolveToolPath(ctx.cwd, input.path),
					thenRun: then_run,
					bashOptions: options.bashOptions,
					signal,
					ctx,
					mutate: () => baseEdit(ctx.cwd).execute(toolCallId, editInput, signal, onUpdate, ctx),
				});
				announceSavings(status, toolCallId, ctx);
				return result;
			},
			renderCall: (args, theme, context) => {
				const base = baseEdit(context.cwd).renderCall!(args, theme, context);
				return showsSavingsBanner(args.then_run, context)
					? renderSolPiTool(theme, "Action Fusion", "1 model round-trip avoided", base)
					: base;
			},
			renderResult: (result, resultOptions, theme, context) => {
				const base = baseEdit(context.cwd).renderResult!(result, resultOptions, theme, context);
				return showsSavingsBanner(context.args.then_run, context)
					? renderSolPiTool(theme, "Action Fusion", "1 model round-trip avoided", base)
					: base;
			},
		});

		pi.registerTool<typeof writeParameters, undefined>({
			...writeTemplate,
			parameters: writeParameters,
			// ADAPT-PATCH(hashline-fusion): 同上，内置 write 的归一化也不能吃掉 then_run。
			prepareArguments: keepThenRun(writeTemplate.prepareArguments),
			async execute(toolCallId, input, signal, onUpdate, ctx) {
				const { then_run, ...writeInput } = input as typeof input & { then_run?: ThenRunInput };
				const { result, status } = await runFusedMutation({
					toolCallId,
					absolutePath: resolveToolPath(ctx.cwd, input.path),
					thenRun: then_run,
					bashOptions: options.bashOptions,
					signal,
					ctx,
					mutate: () => baseWrite(ctx.cwd).execute(toolCallId, writeInput, signal, onUpdate, ctx),
				});
				announceSavings(status, toolCallId, ctx);
				return result;
			},
			renderCall: (args, theme, context) => {
				const base = baseWrite(context.cwd).renderCall!(args, theme, context);
				return showsSavingsBanner(args.then_run, context)
					? renderSolPiTool(theme, "Action Fusion", "1 model round-trip avoided", base)
					: base;
			},
			renderResult: (result, resultOptions, theme, context) => {
				const base = baseWrite(context.cwd).renderResult!(result, resultOptions, theme, context);
				return showsSavingsBanner(context.args.then_run, context)
					? renderSolPiTool(theme, "Action Fusion", "1 model round-trip avoided", base)
					: base;
			},
		});
	};
}

export type { ThenRunInput } from "./then-run.ts";
export {
	assertUnchangedBeforeCommand,
	executeMutationThenRun,
	THEN_RUN_FAILED,
	THEN_RUN_SKIPPED,
	THEN_RUN_SUCCEEDED,
} from "./then-run.ts";

export function registerActionFusion(pi: ExtensionAPI): void {
	createActionFusionExtension()(pi);
}

export default registerActionFusion;
