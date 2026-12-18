// A Markdown file a Worker bundles as a Text module (see skillText.workerd.ts).
declare module "*.md" {
  const text: string;
  export default text;
}
