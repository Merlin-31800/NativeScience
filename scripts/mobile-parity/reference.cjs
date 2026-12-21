const fs = require("node:fs"),
  path = require("node:path"),
  esbuild = require("esbuild");
const root = path.resolve(__dirname, "../.."),
  ref = path.resolve(root, "../../reference/paseo/packages"),
  mobile = path.join(root, "apps/mobile");
const mod = path.join(mobile, "node_modules");
const app = path.join(ref, "app/src"),
  out = path.join(root, ".tmp/parity");
fs.mkdirSync(out, { recursive: true });
const source = (file) => fs.readFileSync(path.resolve(app, file), "utf8");
const get = (file, regex) => {
  let m = source(file).match(regex);
  if (!m) throw Error(file + " changed, check adapter");
  return m[1];
};
const send = "composer/input/input.tsx",
  geometry = "components/ui/control-geometry.ts";
const button = get(send, /  sendButtonDisc: (\{[^}]+\})/);
const refStyles = [
  "const isWeb=true; const TOOLBAR_DISC_SIZE=" +
    get(geometry, /const TOOLBAR_DISC_SIZES = \{ touch: (\d+)/) +
    ";",
  "export const glyph=" + get(geometry, /TOUCH_ICON_SIZE: .*?md: (\d+)/) + ";",
  "export const stroke=" +
    get(geometry, /const ICON_STROKE_WIDTHS = \{\s+touch: ([\d.]+)/) +
    ";",
  "export function original(theme){return {foreground:theme.colors.accentForeground,target:" +
    get(send, /  sendButton: (\{[^}]+\})/) +
    ",disabled:" +
    get(send, /  buttonDisabled: (\{[^}]+\})/) +
    ",send:" +
    button +
    ", pressed:" +
    get(send, /  discPressed: (\{[^}]+\})/) +
    ",",
  "gap:" +
    get("styles/density.ts", /MARKDOWN_BLOCK_GAP = \{ compact: (\d+)/) +
    ",",
  "bubble:" + get("components/message.tsx", /  bubble: (\{[^}]+\})/) + ",",
  "text:" +
    get(
      "components/message.tsx",
      /const userMessageStylesheet[\s\S]*?\n  text: (\{[\s\S]*?\n  \})/,
    ).replace(" as const", "") +
    "}}",
].join("\n");
const options = {
  bundle: true,
  platform: "browser",
  jsx: "automatic",
  target: "es2022",
  logLevel: "silent",
  resolveExtensions: [
    ".web.tsx",
    ".web.ts",
    ".web.js",
    ".tsx",
    ".ts",
    ".js",
    ".json",
  ],
  define: { "process.env.NODE_ENV": '"production"', __DEV__: "false" },
  nodePaths: [mod],
  alias: {
    react: path.join(mod, "react"),
    "react-dom": path.join(mod, "react-dom"),
    "react-native": path.join(mod, "react-native-web"),
    "@": app,
    "@getpaseo/highlight": path.join(mod, "@getpaseo/highlight"),
    "markdown-it": path.join(mod, "markdown-it"),
  },
  plugins: [
    {
      name: "isolated",
      setup(b) {
        b.onResolve(
          { filter: /^(@\/constants\/platform|katex|spec)$/ },
          (args) => ({ path: args.path, namespace: "adapter" }),
        );
        b.onLoad({ filter: /.*/, namespace: "adapter" }, (args) => ({
          contents:
            args.path === "spec"
              ? refStyles
              : args.path === "katex"
                ? "export default undefined"
                : "export const isWeb=true,isNative=false;",
        }));
      },
    },
  ],
};
async function build() {
  await esbuild.build({
    ...options,
    stdin: {
      contents:
        'import {lightTheme,darkTheme} from "@/styles/theme";import {createMarkdownStyles} from "@/components/markdown/styles"; import {original} from "spec";const data=[lightTheme,darkTheme].map(theme=>({styles:createMarkdownStyles(theme,{blockGap:original(theme).gap}).markdownStyle,original:original(theme),border:theme.colors.border,canvas:theme.colors.surface0}));console.log(JSON.stringify(data))',
      resolveDir: app,
    },
    platform: "node",
    outfile: path.join(out, "spec.cjs"),
  });
  if (process.argv.includes("--spec")) return;
  await esbuild.build({
    ...options,
    entryPoints: [path.resolve(__dirname, "fixtures.tsx")],
    outfile: path.join(out, "test.js"),
    alias: {
      ...options.alias,
      enriched: path.resolve(
        ref,
        "react-native-enriched-markdown/src/web/EnrichedMarkdownText.tsx",
      ),
      local: path.resolve(mobile, "src"),
    },
  });
}
build().catch((e) => {
  console.error(e.message.slice(0, 1100));
  process.exitCode = 1;
});
