// Vite's "?raw" import: the file's contents as a string. The Worker uses it to
// serve the built widget pages (widgets/dist/*.html) as ui:// resources.
declare module "*.html?raw" {
  const html: string;
  export default html;
}

// The same for the skill files (skills/*/**.md), served by src/skills.ts.
declare module "*.md?raw" {
  const markdown: string;
  export default markdown;
}
