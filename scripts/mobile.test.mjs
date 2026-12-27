import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { require } from "./test-loader.mjs";
const { SpeechServer } = require("../server/endpoint.ts");
const { messages } = require("../client/i18n.ts");
const { PluginTranslationRuntime } = await import("../node_modules/@getpaseo/plugin/dist/client/translations.js");

test("Paseo locale changes and English fallback", () => {
  const { en, ko } = messages.resources;
  assert.deepEqual(Object.keys(en).sort(), Object.keys(ko).sort());
  for (const [locale, catalog] of Object.entries(messages.resources)) {
    assert.deepEqual(Object.keys(catalog).sort(), Object.keys(en).sort(), locale);
    for (const key of Object.keys(en)) {
      assert.ok(catalog[key].trim());
      assert.deepEqual(catalog[key].match(/{{\w+}}/g), en[key].match(/{{\w+}}/g), key);
    }
  }
  let language = "ko-KR";
  const runtime = new PluginTranslationRuntime({ getLocale: () => language, subscribe: () => () => {} });
  assert.equal(runtime.t(messages, "language"), "받아쓰기 언어");
  assert.match(runtime.t(messages, "guide"), /기본 마이크/);
  assert.match(runtime.t(messages, "onnxHelp", {size:"4.5"}), /4\.5GB/);
  language = "ja-JP";
  assert.equal(runtime.t(messages, "language"), "音声入力の言語");
  language = "zh-CN";
  assert.equal(runtime.t(messages, "language"), "听写语言");
  language = "en-US";
  assert.equal(runtime.t(messages, "language"), "Language");
  language = "fr";
  assert.equal(runtime.t(messages, "language"), "Language");
  runtime.dispose();
});

async function speechEndpoint(ctx, transcribe, correct) {
  const dir = mkdtempSync(join(tmpdir(), "live-speech-"));
  const previous = process.env.LIVE_DICTATION_HOME;
  process.env.LIVE_DICTATION_HOME = dir;
  const server = new SpeechServer(transcribe, async () => false, correct);
  ctx.after(async () => {
    await server.close();
    if (previous === undefined) delete process.env.LIVE_DICTATION_HOME;
    else process.env.LIVE_DICTATION_HOME = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  await server.set(0);
  return async (path, format = "json") => {
    const body = new FormData();
    body.set("file", new Blob(["audio fixture"]), "recording.bin");
    body.set("response_format", format);
    body.set("prompt", "private hint");
    body.set("agentId", "ignored");
    const response = await fetch(`http://127.0.0.1:${server.server.address().port}${path}`, {
      method: "POST", headers: { Authorization: "Bearer local" }, body,
    });
    assert.equal(response.status, 200);
    return format.endsWith("json") ? response.json() : response.text();
  };
}

const correctedPath = "/corrected/v1/audio/transcriptions";

test("only the exact opt-in speech route corrects the transcript before formatting", async ctx => {
  const log = ctx.mock.method(console, "log", () => {});
  const { correctSpeech } = require("../server/correction.ts");
  const calls = [];
  const raw = { text: "파세오", language: "ko", duration: 2 };
  const post = await speechEndpoint(ctx, async () => raw, text => correctSpeech(text,
    async () => ({ key: "fixture", model: "provider/model", effort: "low", prompt: "Fix names", env: {} }),
    async (url, init) => {
      calls.push({ url, init });
      return Response.json({ choices: [{ finish_reason: "stop", message: { content: "Paseo" } }] });
    }));
  for (const path of ["/v1/audio/transcriptions", "/audio/transcriptions", `/other${correctedPath}`,
    "/corrected/audio/transcriptions", `${correctedPath}/`, `/v1/audio/transcriptions?next=${correctedPath}`]) {
    assert.deepEqual(await post(path), { text: raw.text, language: "ko" });
  }
  assert.equal(calls.length, 0);
  assert.equal(log.mock.callCount(), 0);
  const result = await post(correctedPath, "verbose_json");
  assert.equal(result.text, "Paseo");
  assert.equal(result.segments[0].text, "Paseo");
  assert.equal(result.duration, 2);
  assert.equal(result.language, "ko");
  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.equal(url, "https://ai-gateway.vercel.sh/v1/chat/completions");
  assert.equal(init.headers.Authorization, "Bearer fixture");
  const body = JSON.parse(init.body);
  assert.equal(body.model, "provider/model");
  assert.equal(body.reasoning_effort, "low");
  assert.deepEqual(body.providerOptions.gateway.only, ["token-pass"]);
  assert.deepEqual(body.messages, [
    { role: "system", content: "Fix names" },
    { role: "user", content: JSON.stringify({ context: [], text: "파세오" }) },
  ]);
  assert.equal(await post(correctedPath, "text"), "Paseo");
  assert.deepEqual(await post(correctedPath), { text: "Paseo", language: "ko" });
  assert.equal(raw.text, "파세오");
  assert.equal(log.mock.callCount(), 3);
  for (const call of log.mock.calls) {
    assert.equal(call.arguments.length, 1);
    assert.match(call.arguments[0], /^live-dictation: mobile correction model=provider\/model status=corrected elapsed=\d+ms input=3 returned=5$/);
  }
});

test("opt-in speech returns raw text on disabled correction, key and Gateway failures", async ctx => {
  const log = ctx.mock.method(console, "log", () => {});
  const { correctSpeech } = require("../server/correction.ts");
  const raw = { text: "  원문  " };
  let options = async () => null;
  let request = ctx.mock.fn();
  const post = await speechEndpoint(ctx, async () => raw, text => correctSpeech(text, options, request));
  assert.deepEqual(await post(correctedPath), raw);
  options = async () => { throw new Error("private settings or key diagnostic"); };
  assert.deepEqual(await post(correctedPath), raw);
  options = async () => ({ key: "", env: {} });
  assert.deepEqual(await post(correctedPath), raw);
  assert.equal(request.mock.callCount(), 0);

  options = async () => ({ key: "fixture", env: { LIVE_DICTATION_CORRECTION_TIMEOUT_MS: "100" } });
  for (const response of [
    new Response("private", { status: 401 }),
    new Response("private", { status: 503 }),
    Response.json({ choices: [{ finish_reason: "length", message: { content: "partial" } }] }),
    Response.json({ choices: [{ finish_reason: "stop", message: { content: "  " } }] }),
  ]) {
    request = async () => response;
    assert.deepEqual(await post(correctedPath), raw);
  }
  let signal;
  request = async (_, init) => {
    signal = init.signal;
    return new Promise(() => {});
  };
  assert.deepEqual(await post(correctedPath), raw);
  assert.ok(signal.aborted);
  assert.equal(log.mock.callCount(), 8);
  for (const [i, call] of log.mock.calls.entries()) {
    const model = i < 2 ? "unknown" : "deepseek/deepseek-v4.1-flash";
    const status = i === 0 ? "skipped" : "failed";
    assert.deepEqual(call.arguments.map(line => line.replace(/elapsed=\d+ms/, "elapsed=Nms")), [
      `live-dictation: mobile correction model=${model} status=${status} elapsed=Nms input=6 returned=6`,
    ]);
  }
});

test("mobile diagnostics use the resolved model, redact unsafe IDs and distinguish unchanged text", async ctx => {
  const { correctSpeech } = require("../server/correction.ts");
  const log = ctx.mock.method(console, "log", () => {});
  const text = "private draft";
  for (const override of [" vendor/actual ", "vendor/chat\nprivate", "https://private", "a/" + "b".repeat(160)]) {
    const options = async () => ({
      model: "vendor/selected", env: { LIVE_DICTATION_CORRECTION_MODEL: override },
      key: "private key", prompt: "private prompt",
    });
    const request = async () => Response.json({ choices: [{ finish_reason: "stop", message: { content: text } }] });
    assert.equal(await correctSpeech(text, options, request), text);
  }
  assert.equal(log.mock.callCount(), 4);
  for (const [i, call] of log.mock.calls.entries()) {
    assert.deepEqual(call.arguments.map(line => line.replace(/elapsed=\d+ms/, "elapsed=Nms")), [
      `live-dictation: mobile correction model=${i ? "unknown" : "vendor/actual"} status=unchanged elapsed=Nms input=13 returned=13`,
    ]);
  }
});

test("empty and oversized speech skips even reading correction settings or keys", async ctx => {
  let text;
  const correct = ctx.mock.fn(async () => "corrected");
  const post = await speechEndpoint(ctx, async () => ({ text }), correct);
  for (text of ["", "  ", "x".repeat(8001)]) {
    assert.equal(await post(correctedPath, "text"), text);
  }
  assert.equal(correct.mock.callCount(), 0);
  text = "x".repeat(8000);
  assert.equal(await post(correctedPath, "text"), "corrected");
});

test("loopback OpenAI mobile audio formats, errors and cleanup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "live-audio-"));
  const previous = process.env.LIVE_DICTATION_HOME;
  process.env.LIVE_DICTATION_HOME = dir;
  let calls = 0;
  const server = new SpeechServer(async ({ path, model, language }) => {
    const bytes = readFileSync(path);
    assert.equal(bytes.toString("ascii", 0, 4), "RIFF");
    assert.equal(bytes.readUInt16LE(22), 1);
    assert.equal(bytes.readUInt32LE(24), 16000);
    assert.equal(model, "2b");
    assert.equal(language, "ko");
    calls++;
    return { text: "테스트" };
  }, async () => true);
  try {
    await server.set(0);
    const addr = server.server.address();
    assert.equal(addr.address, "127.0.0.1");
    const url = "http://127.0.0.1:" + addr.port + "/v1/audio/transcriptions";
    const post = (bytes, headers = {Authorization:"Bearer local"}) => {
      const form = new FormData();
      form.set("file", new Blob([bytes]), "recording.bin");
      form.set("model","2b");
      form.set("language","ko-KR");
      return fetch(url,{method:"POST",headers,body:form});
    };
    const cases = [
      ["wav", "-ar", "16000"], ["wav", "-c:a", "pcm_s24le", "-ac", "2"],
      ["wav", "-c:a", "pcm_mulaw", "-ar", "8000"], ["m4a"], ["mp4", "-c:a", "aac"],
      ["3gp", "-c:a", "aac"], ["aac"], ["mp3"], ["ogg", "-c:a", "libvorbis"],
      ["opus", "-c:a", "libopus"], ["webm", "-c:a", "libopus"], ["flac"],
      ["amr", "-ar", "8000", "-c:a", "libopencore_amrnb"], ["caf"], ["aiff"], ["wma"],
    ];
    for (const [ext, ...flags] of cases) {
      const path = join(dir,"sample."+ext);
      execFileSync("ffmpeg", ["-y","-loglevel","error","-f","lavfi","-i","sine=duration=0.6",...flags,path]);
      const response = await post(readFileSync(path));
      assert.equal(response.status,200, ext + (response.ok ? "" : await response.text()));
      assert.equal((await response.json()).text,"테스트");
    }
    assert.equal((await post("bad",{})).status,401);
    assert.equal((await post("bad",{Origin:"https://example.com"})).status,403);
    assert.equal((await post("bad")).status,400);
    assert.equal((await post("0000ftypbroken")).status,400);
    assert.deepEqual(readdirSync(join(dir,"paseo-live-dictation")),[]);
    assert.equal(calls,cases.length);
  } finally {
    await server.close();
    if (previous === undefined) delete process.env.LIVE_DICTATION_HOME;
    else process.env.LIVE_DICTATION_HOME = previous;
    rmSync(dir,{recursive:true,force:true});
  }
});

function settingsScreen(ctx, gatewayKeyRegistered = false) {
  const ts = require("typescript");
  const src = readFileSync(new URL("../client/settings-screen.tsx",import.meta.url),"utf8");
  const {outputText} = ts.transpileModule(src,{compilerOptions:{
    jsx:ts.JsxEmit.ReactJSX, module:ts.ModuleKind.CommonJS, target:ts.ScriptTarget.ES2022,
  }});
  const runtime = new PluginTranslationRuntime({getLocale:()=>"ko-KR",subscribe:()=>()=>{}});
  const t = (key,opts)=>runtime.t(messages,key,opts);
  ctx.after(() => runtime.dispose());
  const values={model:"2b",python:"python",speechServer:"on",speechServerLog:"on",speechServerPort:9888,
    correctionModel:"provider/a",correctionEffort:"none"};
  const saves = [];
  const catalog = { data: { models: [
    {id:"provider/a",name:"A",efforts:["none","high"]},
    {id:"provider/b",name:"B",efforts:["low","high","max"]},
  ]}, refetch:ctx.mock.fn() };
  const resetQueries = ctx.mock.fn();
  const state = new Map();
  let hook;
  const mocks = {
    react:{useRef:current=>({current}),useState:value=>{
      const key = hook++;
      if (!state.has(key)) state.set(key,value);
      return [state.get(key),next=>state.set(key,next)];
    },useSyncExternalStore:()=>({phase:"idle"})},
    "react-native":{Text:"Text"},
    "@getpaseo/plugin/client":{
      useSettings:()=>({status:"ready",values,save:next=>saves.push(next)}),
      useRpc:()=>async()=>({result:"keyStored"}),
    },
    "@getpaseo/plugin/client/ui":new Proxy({},{get:(_,k)=>k}),
    "@tanstack/react-query":{
      useQueryClient:()=>({resetQueries}),
      useQuery:({queryKey,enabled,refetchOnMount})=>{
        if(queryKey[0]==="dictation-status")return {data:{ok:true,models:{"2b":true},gatewayKeyRegistered},refetch:()=>{}};
        return Object.assign(catalog,{enabled,queryKey,refetchOnMount});
      },
    },
    "./live-panel":{}, "./fields":{}, "../shared/plugins":require("../shared/plugins.ts"),
    "./i18n":{...require("../client/i18n.ts"),useMessages:()=>({t})},
  };
  const exports={};
  new Function("require","exports",outputText)(name=>mocks[name]??require(name),exports);
  const screen = exports.createSettingsScreen({});
  const render = props => { hook = 0; return screen(props); };
  return {render,t,values,saves,catalog,resetQueries};
}

test("settings render the host URL and privacy notice on iOS and Android without the computer mic test", ctx => {
  const {render,t,catalog} = settingsScreen(ctx, true);
  for(const platform of ["ios","android","web"]) {
    const tree=render({theme:{colors:{}},layout:{platform}});
    const content=JSON.stringify(tree);
    assert.ok(content.includes("http://127.0.0.1:9888/v1"));
    assert.ok(content.includes("http://127.0.0.1:9888/corrected/v1"));
    assert.ok(content.includes(t("phoneCorrection")));
    assert.ok(content.includes(t("recordingNotice")));
    assert.equal(content.includes(t("tryIt")),platform==="web");
    assert.equal(content.split(t("endpoint")).length,2);
    assert.equal(catalog.enabled,platform==="web");
    assert.equal(content.includes(t("correctionModel")),platform==="web");
    if(platform!=="web")assert.equal(tree.props.children[0].props.title,t("phone"));
  }
});

function gatewayRows(render) {
  const tree = render({theme:{colors:{}},layout:{platform:"web"}});
  const section = tree.props.children.find(child => child?.props?.title === "Vercel AI Gateway");
  return section.props.children.props.children.filter(Boolean).map(row => row.props);
}

test("prompt edits stay local until Save and restoring defaults affects only the prompt", async ctx => {
  const {defaultCorrectionPrompt} = require("../shared/correction.ts");
  const {render,t,values,saves} = settingsScreen(ctx,true);
  const rows = () => {
    const tree = render({theme:{colors:{}},layout:{platform:"web",compact:true}});
    const section = tree.props.children.find(child => child?.props?.title === t("correctionPrompt"));
    return section.props.children.props.children.map(row=>row.props);
  };
  assert.equal(rows()[0].value, defaultCorrectionPrompt);
  rows()[0].onChangeText("   ");
  assert.ok(rows()[1].disabled);
  rows()[0].onChangeText("내 지침");
  assert.equal(saves.length,0);
  await rows()[1].onPress();
  assert.deepEqual(saves[0],{...values,correctionPrompt:"내 지침"});
  Object.assign(values,saves[0]);
  rows()[2].onPress();
  assert.equal(rows()[0].value,defaultCorrectionPrompt);
  assert.equal(saves.length,1);
  await rows()[1].onPress();
  assert.deepEqual(saves[1],{...values,correctionPrompt:null});
});

test("Token Pass selection saves one compatible pair and retains supported effort", async ctx => {
  const {render,t,catalog,values,saves,resetQueries} = settingsScreen(ctx,true);
  const rows = gatewayRows(render);
  const model = rows.find(row => row.label === t("correctionModel"));
  const effort = rows.find(row => row.label === t("correctionEffort"));
  assert.deepEqual(model.options,[{value:"provider/a",label:"A"},{value:"provider/b",label:"B"}]);
  assert.deepEqual(effort.options.map(option => option.value),["none","high"]);
  model.onValueChange("provider/b");
  effort.onValueChange("high");
  assert.deepEqual(saves,[
    {...values,correctionModel:"provider/b",correctionEffort:"low"},
    {...values,correctionEffort:"high"},
  ]);
  values.correctionEffort = "high";
  gatewayRows(render).find(row => row.label === t("correctionModel")).onValueChange("provider/b");
  assert.deepEqual(saves[2],{...values,correctionModel:"provider/b"});
  await rows.find(row => row.label === "Token Pass API Key").onPress();
  assert.deepEqual(resetQueries.mock.calls[0].arguments,[{queryKey:catalog.queryKey}]);
});

test("opening settings refreshes the catalog; manual refresh exposes new models without changing saved settings", ctx => {
  const {render,t,catalog,values,saves} = settingsScreen(ctx,true);
  const refresh = () => gatewayRows(render).find(row => row.label === t("modelList"));
  refresh().onPress();
  assert.equal(catalog.refetchOnMount,"always");
  assert.equal(catalog.refetch.mock.callCount(),1);
  catalog.isFetching = true;
  assert.equal(refresh().disabled,true);
  catalog.isFetching = false;
  catalog.data.models.push({id:"new/chat",name:"New",efforts:[]});
  const model = gatewayRows(render).find(row => row.label === t("correctionModel"));
  assert.deepEqual(model.options.at(-1),{value:"new/chat",label:"New"});
  assert.equal(saves.length,0);
  model.onValueChange("new/chat");
  assert.deepEqual(saves[0],{...values,correctionModel:"new/chat",correctionEffort:null});
  Object.assign(values,saves[0]);
  assert.ok(!gatewayRows(render).some(row => row.label === t("correctionEffort")));
});

test("Token Pass requires a key, allows replacing an unavailable model and retries catalog errors", ctx => {
  const noKey = settingsScreen(ctx);
  assert.ok(!gatewayRows(noKey.render).some(row => row.options));
  assert.equal(noKey.catalog.enabled,false);
  const {render,t,catalog,values,saves} = settingsScreen(ctx,true);
  values.correctionModel = "retired";
  const rows = gatewayRows(render);
  const model = rows.find(row => row.label === t("correctionModel"));
  assert.match(model.error,/retired/);
  assert.ok(!rows.some(row => row.label === t("correctionEffort")));
  assert.equal(saves.length,0);
  model.onValueChange("provider/a");
  assert.equal(saves[0].correctionModel,"provider/a");
  catalog.isError = true;
  gatewayRows(render).find(row => row.actionLabel === t("retry")).onPress();
  assert.equal(catalog.refetch.mock.callCount(),1);
});
