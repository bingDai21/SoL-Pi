/*
 * SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
 * SPDX-License-Identifier: MIT
 */

import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Container, Text } from "@earendil-works/pi-tui";

export type SolPiTuiMechanism =
	| "Action Fusion"
	| "Observation Pack"
	| "Luna Delegating"
	| "Online Context Compact";

const STATUS_KEY = "sol-pi-savings";
const STATUS_DURATION_MS = 4_000;
const INTEGER_FORMAT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const statusTimers = new WeakMap<ExtensionContext["ui"], ReturnType<typeof setTimeout>>();

export function formatSavingsCount(value: number, unit: string): string {
	const count = Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
	return `${INTEGER_FORMAT.format(count)} ${unit}`;
}

function compactDecimal(value: number): string {
	return value.toFixed(1).replace(/\.0$/u, "");
}

export function formatSavingsBytes(value: number): string {
	const bytes = Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
	if (bytes >= 1024 * 1024) {
		return `${compactDecimal(bytes / (1024 * 1024))} MiB removed from future prompts`;
	}
	if (bytes >= 1024) return `${compactDecimal(bytes / 1024)} KiB removed from future prompts`;
	return `${INTEGER_FORMAT.format(bytes)} B removed from future prompts`;
}

/**
 * ADAPT-PATCH(write-renderer-conflict): Pi's `write` renderers reuse
 * `context.lastComponent` and call `setText()` on it without an `instanceof`
 * guard (`component.setText is not a function`). Wrapping the base component in a
 * plain `Container` therefore breaks every frame after the first: Pi catches the
 * throw and silently degrades to a one-line `write content="…"` header, so the
 * block height oscillates between 1 and ~13 rows while a large write streams.
 *
 * Forwarding `setText` to the wrapped base keeps the savings banner and honours
 * the renderer contract, so no local patch of the installed pi build is needed.
 */
class SolPiFusedComponent extends Container {
	private readonly inner: Component | undefined;

	constructor(inner?: Component) {
		super();
		this.inner = inner;
	}

	setText(text: string): void {
		const target = this.inner as { setText?: (value: string) => void } | undefined;
		target?.setText?.(text);
	}
}

export function renderSolPiTool(
	theme: Theme,
	mechanism: SolPiTuiMechanism,
	saving: string,
	base?: Component,
): Component {
	const container = new SolPiFusedComponent(base);
	const title = `${theme.fg("warning", "⚡")} ${theme.fg("accent", theme.bold(`SoL-Pi · ${mechanism}`))}`;
	container.addChild(new Text(title, 0, 0));
	container.addChild(new Text(theme.fg("success", `Money saved · ${saving}`), 0, 0));
	if (base) container.addChild(base);
	return container;
}

export type FusedCallState = {
	fusedBase?: Component;
	fusedOuter?: Component;
	fusedOuterFor?: Component;
};

/**
 * Pi 流式期间会逐帧重入 `renderCall`，并把上一帧返回的组件作为 `context.lastComponent`
 * 交回来。内置 edit/write 渲染器见到 `lastComponent instanceof Box` 就直接接管它，所以每帧
 * 新造一个包装容器，会让内置渲染器把我们的容器当成自己的 call 组件、再被包一层 ——
 * 横幅因此被一遍遍打印。这里把 base 的 lastComponent 换回它自己的组件：
 * 只让 base 看到 base，包装容器只创建一次。
 */
export function isolateBaseLastComponent<T extends object>(
	context: T,
	state: FusedCallState,
): T {
	return state.fusedBase ? ({ ...context, lastComponent: state.fusedBase } as T) : context;
}

export function wrapFusedCall(
	theme: Theme,
	state: FusedCallState,
	base: Component,
): Component {
	state.fusedBase = base;
	if (state.fusedOuter && state.fusedOuterFor === base) return state.fusedOuter;
	const outer = renderSolPiTool(theme, "Action Fusion", "1 model round-trip avoided", base);
	state.fusedOuter = outer;
	state.fusedOuterFor = base;
	return outer;
}

/**
 * Whether a tool call was made by another tool through `ctx.executeTool()`,
 * such as a codemode script, rather than by the model. Pi 0.99+ gives such
 * calls the id `<calling id>/<n>` (documented on `ExtensionToolContext`) and
 * passes no other marker to `execute()`. Provider-issued ids do not end in
 * `/<digits>`; a false match would only suppress a savings notice.
 */
export function isNestedToolCallId(toolCallId: string): boolean {
	return /\/\d+$/u.test(toolCallId);
}

export function showSolPiSavings(
	context: ExtensionContext,
	mechanism: SolPiTuiMechanism,
	saving: string,
): void {
	if (context.mode !== "tui") return;
	// Footer status only. `ui.notify` appends a permanent line to the transcript, and
	// a fused call already draws the same two lines inside its own tool row — so one
	// banner per call turned scrollback into a wall of "Money saved" blocks.
	context.ui.setStatus(STATUS_KEY, `⚡ ${mechanism} · ${saving}`);

	const previous = statusTimers.get(context.ui);
	if (previous) clearTimeout(previous);
	const timer = setTimeout(() => {
		if (statusTimers.get(context.ui) !== timer) return;
		statusTimers.delete(context.ui);
		context.ui.setStatus(STATUS_KEY, undefined);
	}, STATUS_DURATION_MS);
	if (typeof timer === "object" && "unref" in timer) timer.unref();
	statusTimers.set(context.ui, timer);
}
