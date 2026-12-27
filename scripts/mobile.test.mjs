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
  const mocks = {
    react:{useRef:current=>({current}),useState:value=>[value,()=>{}],useSyncExternalStore:()=>({phase:"idle"})},
    "react-native":{Text:"Text"},
    "@getpaseo/plugin/client":{
      useSettings:()=>({status:"ready",values,save:next=>saves.push(next)}),
      useRpc:()=>async()=>({result:"keyStored"}),
    },
    "@getpaseo/plugin/client/ui":new Proxy({},{get:(_,k)=>k}),
    "@tanstack/react-query":{
      useQueryClient:()=>({resetQueries}),
      useQuery:({queryKey,enabled})=>{
        if(queryKey[0]==="dictation-status")return {data:{ok:true,models:{"2b":true},gatewayKeyRegistered},refetch:()=>{}};
        return Object.assign(catalog,{enabled,queryKey});
      },
    },
    "./live-panel":{}, "./fields":{}, "../shared/plugins":require("../shared/plugins.ts"),
    "./i18n":{...require("../client/i18n.ts"),useMessages:()=>({t})},
  };
  const exports={};
  new Function("require","exports",outputText)(name=>mocks[name]??require(name),exports);
  const render = exports.createSettingsScreen({});
  return {render,t,values,saves,catalog,resetQueries};
}

test("settings render the host URL and privacy notice on iOS and Android without the computer mic test", ctx => {
  const {render,t,catalog} = settingsScreen(ctx, true);
  for(const platform of ["ios","android","web"]) {
    const tree=render({theme:{colors:{}},layout:{platform}});
    const content=JSON.stringify(tree);
    assert.ok(content.includes("http://127.0.0.1:9888/v1"));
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
