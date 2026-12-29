/** Layer rules for src/. Run with `bun run deps`. */
module.exports = {
  forbidden: [
    {
      name: "only-tui-uses-opentui",
      comment: "The QR encoder is a separate package without a renderer.",
      severity: "error",
      from: { path: "^src/", pathNot: "^src/tui/" },
      to: { path: "@opentui/", pathNot: "@opentui/qrcode/" },
    },
    {
      name: "only-native-ts-loads-the-module",
      severity: "error",
      from: { path: "^src/", pathNot: "^src/engine/native\\.ts$" },
      to: { path: "\\.node$" },
    },
    {
      name: "session-and-render-stay-headless",
      severity: "error",
      from: { path: "^src/(session|render)/" },
      to: { path: "^src/(tui|cli|bin)/|^src/engine/(native|client)\\.ts$" },
    },
    {
      name: "engine-and-core-know-no-app-code",
      severity: "error",
      from: { path: "^src/(engine|core)/" },
      to: { path: "^src/(tui|cli|session|render|bin)/" },
    },
    {
      name: "commands-never-load-the-interface",
      severity: "error",
      from: { path: "^src/cli/" },
      to: { path: "^src/tui/" },
    },
    { name: "no-cycles", severity: "error", from: {}, to: { circular: true } },
  ],
  options: { doNotFollow: { path: "node_modules" }, tsPreCompilationDeps: true },
};
