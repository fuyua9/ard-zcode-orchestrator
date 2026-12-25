#!/usr/bin/env node
/**
 * dispatch_m27_ssot.mjs — M27 SSOT invariant checks (helper for dispatch_mistake_tests_ext.mjs).
 *
 * Keeps dispatch_mistake_tests_ext.mjs <= 500 lines by isolating the M27 SSOT regression:
 *   (a) live zero-drift check + disabled models hidden + strict Zod schema on the real provider_config.json files;
 *   (b) isolated temp-file fixture toggling bailianApi / opencodeGoPlan / OpenRouter model,
 *       proving auto-sync works without touching unmanaged providers.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  buildTimeAwareLadder,
  PROVIDER_IDS,
} from "../../antigravity-command-hmcode/scripts/hmcode_ctl.mjs";
import { syncProviderConfigsFromSsot, buildSsotSummary } from "./dispatch_ssot.mjs";
import { loadBackendsConfig } from "./dispatch_ctl.mjs";

function ruleFor(pmr, mid, pid) {
  return pmr.find((r) => r?.modelId === mid && r?.providerId === pid);
}

/** Run both M27 sub-checks against `ssotCfg` (live backends.json). Returns { ok, detail }. */
export function runM27SsotTests(ssotCfg) {
  const m27CfgPaths = [
    path.join(os.homedir(), ".hmcode", ".zcode", "v2", "provider_config.json"),
    path.join(os.homedir(), ".zcode", "v2", "provider_config.json"),
  ];
  const syncRes = syncProviderConfigsFromSsot(ssotCfg, { checkOnly: true });
  const summary = buildSsotSummary(ssotCfg);
  const m27CfgOk = m27CfgPaths.every((p) => {
    let d = null;
    try { d = JSON.parse(fs.readFileSync(p, "utf8")); } catch { return false; }
    const keys = Object.keys(d?.config?.providerConfigRules || {});
    if (JSON.stringify(keys) !== JSON.stringify(["providerRules"])) return false;
    const pmr = d?.config?.modelConfigRules?.providerModelRules || [];
    const ultraR1 = ruleFor(pmr, "nvidia/nemotron-3-ultra-550b-a55b:free", PROVIDER_IDS.OPENROUTER_1);
    const ultraR2 = ruleFor(pmr, "nvidia/nemotron-3-ultra-550b-a55b:free", PROVIDER_IDS.OPENROUTER_2);
    const vlR1 = ruleFor(pmr, "nvidia/nemotron-3.5-super-vl:free", PROVIDER_IDS.OPENROUTER_1);
    const museR1 = ruleFor(pmr, "muse-ember-1.1-free", PROVIDER_IDS.OPENCODE);
    const museR2 = ruleFor(pmr, "muse-ember-1.1-free", PROVIDER_IDS.OPENCODE_RESPONSES);
    const bailianQwen4Max = ruleFor(pmr, "qwen4-max", "bailian");
    const bailianDs1017 = ruleFor(pmr, "deepseek-v4.1-flash-1017", "bailian");
    const geminiCarbon = ruleFor(pmr, "gemini-4-carbon", PROVIDER_IDS.GEMINI_LOCAL);
    return Boolean(ultraR1) && ultraR1.config.enabled === false &&
      Boolean(ultraR2) && ultraR2.config.enabled === false &&
      Boolean(vlR1) && vlR1.config.enabled === true &&
      Boolean(museR1) && museR1.config.enabled === false &&
      Boolean(museR2) && museR2.config.enabled === false &&
      Boolean(bailianQwen4Max) && bailianQwen4Max.config.enabled === false &&
      Boolean(bailianDs1017) && bailianDs1017.config.enabled === false &&
      Boolean(geminiCarbon) && geminiCarbon.config.enabled === true; // unmanaged provider untouched
  });

  const cleanState = { peakCursor: 0, openrouterKeyCursor: 0, cooldowns: {} };
  const peakLadder = buildTimeAwareLadder({ dateInput: "2026-12-14T15:00:00+08:00", tier: "core", schedulerState: cleanState }).ladder;
  const ultraInLadder = peakLadder.some((x) => x.modelId === "nvidia/nemotron-3-ultra-550b-a55b:free");
  const vlInLadder = peakLadder.some((x) => x.modelId === "nvidia/nemotron-3.5-super-vl:free");

  const liveOk =
    syncRes.ok === true && syncRes.drifted.length === 0 &&
    m27CfgOk &&
    !ultraInLadder && vlInLadder &&
    summary.openRouterActive.includes("nvidia/nemotron-3.5-super-vl:free") &&
    summary.openRouterActive.includes("recursive/flint-v1.1:free") &&
    summary.openRouterDisabled.includes("nvidia/nemotron-3-ultra-550b-a55b:free") &&
    summary.providerConfigSync.ok === true && summary.providerConfigSync.drifted.length === 0;

  // (b) Isolated temp-file fixture: toggling bailianApi/opencodeGoPlan/OpenRouter model auto-syncs,
  //     unmanaged providers (google-gemini) untouched.
  const tmpFixture = path.join(os.tmpdir(), `m27-fixture-${process.pid}.json`);
  const fixtureCfg = JSON.parse(JSON.stringify(ssotCfg));
  fixtureCfg.bailianApi = "off";
  fixtureCfg.opencodeGoPlan = "off";
  const fixtureDoc = {
    schemaVersion: 1,
    config: {
      providerConfigRules: { providerRules: [
        { providerId: "bailian", providerName: "百炼", config: { group: "standard-personal", access: { type: "api-key", apiKey: "fix-bailian" }, api: { type: "openai-chat-completions", baseUrl: "https://example.bailian" }, personalModelIds: ["qwen4-max", "deepseek-v4.1-flash-1017"], modelOrder: ["qwen4-max", "deepseek-v4.1-flash-1017"] } },
        { providerId: PROVIDER_IDS.OPENROUTER_1, providerName: "openrouter", config: { group: "standard-personal", access: { type: "api-key", apiKey: "fix-or1" }, api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:18743/api/v1" }, personalModelIds: ["nvidia/nemotron-3.5-super-vl:free", "nvidia/nemotron-3-ultra-550b-a55b:free"], modelOrder: ["nvidia/nemotron-3.5-super-vl:free", "recursive/flint-v1.1:free", "nvidia/nemotron-3-ultra-550b-a55b:free"] } },
        { providerId: PROVIDER_IDS.GEMINI_LOCAL, providerName: "google-gemini", config: { group: "standard-personal", access: { type: "api-key", apiKey: "fix-gemini" }, api: { type: "google-generative-ai", baseUrl: "http://127.0.0.1:18744/v1beta" }, personalModelIds: ["gemini-4-carbon"], modelOrder: ["gemini-4-carbon"] } },
      ] },
      modelConfigRules: {
        providerModelRules: [
          { modelId: "qwen4-max", providerId: "bailian", config: { enabled: true } },
          { modelId: "deepseek-v4.1-flash-1017", providerId: "bailian", config: { enabled: true } },
          { modelId: "nvidia/nemotron-3.5-super-vl:free", providerId: PROVIDER_IDS.OPENROUTER_1, config: { enabled: true } },
          { modelId: "nvidia/nemotron-3-ultra-550b-a55b:free", providerId: PROVIDER_IDS.OPENROUTER_1, config: { enabled: true } },
          { modelId: "gemini-4-carbon", providerId: PROVIDER_IDS.GEMINI_LOCAL, config: { enabled: true } },
        ],
        manualProviderModelRules: [],
      },
    },
  };
  let fixtureOk = false;
  try {
    fs.writeFileSync(tmpFixture, JSON.stringify(fixtureDoc, null, 2) + "\n", "utf8");
    const before = JSON.parse(fs.readFileSync(tmpFixture, "utf8"));
    const geminiBefore = before.config.modelConfigRules.providerModelRules.find((r) => r.modelId === "gemini-4-carbon").config.enabled;
    const res = syncProviderConfigsFromSsot(fixtureCfg, { paths: [tmpFixture] });
    const after = JSON.parse(fs.readFileSync(tmpFixture, "utf8"));
    const pmr = after.config.modelConfigRules.providerModelRules;
    const geminiAfter = ruleFor(pmr, "gemini-4-carbon", PROVIDER_IDS.GEMINI_LOCAL);
    const qwen4Max = ruleFor(pmr, "qwen4-max", "bailian");
    const ds1017 = ruleFor(pmr, "deepseek-v4.1-flash-1017", "bailian");
    const ultra = ruleFor(pmr, "nvidia/nemotron-3-ultra-550b-a55b:free", PROVIDER_IDS.OPENROUTER_1);
    fixtureOk = Boolean(res.updated && res.updated.includes(tmpFixture)) &&
      geminiBefore === true && geminiAfter.config.enabled === true &&
      Boolean(qwen4Max) && qwen4Max.config.enabled === false &&
      Boolean(ds1017) && ds1017.config.enabled === false &&
      Boolean(ultra) && ultra.config.enabled === false;
  } catch {
    fixtureOk = false;
  } finally {
    try { fs.unlinkSync(tmpFixture); } catch {}
  }

  return { ok: liveOk && fixtureOk, detail: `liveOk=${liveOk} fixtureOk=${fixtureOk}` };
}
