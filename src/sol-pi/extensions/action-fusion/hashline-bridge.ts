/*
 * SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
 * SPDX-License-Identifier: MIT
 *
 * ADAPT-PATCH(hashline-fusion) v2 — 由 patch-sol-pi-then-run-with-hashline.mjs 生成，勿手改。
 *
 * 作用：把 pi-hashline-edit 的 edit 定义借给 action-fusion 当底板，
 * 让锚点编辑与 then_run 落在同一条工具定义上。
 *
 * 关键点：hashline 的锚点校验依赖它自己 read 工具写下的快照状态（模块级 Map）。
 * 所以这里用「代理 pi」调用 hashline 的扩展工厂，把 read/grep 直接转发给真实 pi、
 * 只截获 edit。这样 read 与 edit 出自同一个模块实例，状态不分裂；
 * 若改成各自由 pi 分别加载，edit 会看不到 read 留下的快照。
 * 入口按相对 bridge 目录解析（../../../../../../../../npm/node_modules/pi-hashline-edit/index.ts），移动整个 agent 目录后仍然可用。
 * 打补丁时的绝对位置: C:/Users/david/.pi/agent/npm/node_modules/pi-hashline-edit/index.ts
 */
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import hashlineExtension from "../../../../../../../../npm/node_modules/pi-hashline-edit/index.ts";

/** 转发给真实 pi 的伴随工具名；其余（edit）由 action-fusion 自己注册。 */
const COMPANION_TOOLS = new Set(["read", "grep"]);

let installed = false;
let capturedEdit: ToolDefinition | undefined;

let installError: Error | undefined;

/** 上次安装 hashline 失败的原因；undefined 表示没失败（或还没尝试）。 */
export function getHashlineInstallError(): Error | undefined {
	return installError;
}

/** action-fusion 用来替换内置 edit 底板；hashline 不可用时返回 undefined。 */
export function getHashlineEditTemplate(): ToolDefinition | undefined {
	return capturedEdit;
}

/** 装载 hashline 的 read/grep（同一模块实例），并截获它的 edit 定义。幂等。 */
export function installHashlineCompanionTools(pi: ExtensionAPI): void {
	if (installed) return;
	installed = true;

	const proxy = {
		registerTool(tool: ToolDefinition): void {
			if (tool.name === "edit") {
				capturedEdit = tool;
				return;
			}
			if (COMPANION_TOOLS.has(tool.name)) {
				pi.registerTool(tool as Parameters<ExtensionAPI["registerTool"]>[0]);
			}
		},
		on(...args: unknown[]): unknown {
			return (pi.on as (...forwarded: unknown[]) => unknown)(...args);
		},
		ui: { notify: () => {} },
	};

	try {
		// SAFETY: hashline 的扩展工厂只用到 registerTool 与 on；其余 ExtensionAPI
		// 成员在注册阶段不会被读到，所以代理对象只需满足这两项。
		hashlineExtension(proxy as unknown as ExtensionAPI);
	} catch (error) {
		// 不再静默吞掉：hashline 装不上时 edit 会回落 Pi 内置定义，锚点语义随之静默消失，
		// 表面上只剩「edit 忽然不接受 LINE#HASH」。留痕 + 导出给诊断，不再让失败隐形。
		installError = error instanceof Error ? error : new Error(String(error));
		console.error("[action-fusion] pi-hashline-edit 加载失败（import: ../../../../../../../../npm/node_modules/pi-hashline-edit/index.ts）:", installError.message);
	}
}


/**
 * hashline 的 prepareArguments 只认 path/edits，会把 then_run 归一化掉；
 * 这里先把它摘出来，归一化完再挂回去。
 */
export function keepThenRun<T>(base?: (args: unknown) => T): (args: unknown) => T {
	return (args: unknown): T => {
		const { then_run, ...rest } = (args ?? {}) as Record<string, unknown>;
		const normalized = base ? base(rest) : (rest as unknown as T);
		if (then_run === undefined) return normalized;
		return { ...(normalized as object), then_run } as T;
	};
}
