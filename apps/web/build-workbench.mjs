import {readFile, writeFile} from 'node:fs/promises';
import {fileURLToPath, URL} from 'node:url';
import {build, normalizePath} from 'vite';

// The opaque workbench frame accepts a single script and stylesheet over
// its private message port. Both builds use the same application entry.
const file = (path) => fileURLToPath(new URL(path, import.meta.url));
const fonts = normalizePath(file('styles/fonts.css'));
const [{output}] = await build({
  root: file('./'),
  configFile: false,
  envDir: false,
  publicDir: false,
  build: {
    write: false,
    target: 'esnext',
    modulePreload: false,
    lib: {entry: file('app.js'), name: 'StruInfoWorkbench', formats: ['iife']},
    cssCodeSplit: false,
    rolldownOptions: {
      output: {format: 'iife', codeSplitting: false},
    },
  },
  plugins: [
    {
      name: 'workbench-system-fonts',
      load(id) {
        if (normalizePath(id) === fonts) return '';
      },
    },
  ],
});
const script = output.find((item) => item.type === 'chunk')?.code;
const styles = output.find((item) => item.fileName.endsWith('.css'))?.source;
const body = (await readFile(file('index.html'), 'utf8')).match(
  /<body class="ef-app">([\s\S]+?)<\/body>/,
)?.[1];
if (
  !body ||
  !script ||
  !styles ||
  output.length !== 2 ||
  script.includes('import.meta')
)
  throw new Error('Unexpected workbench assets');
const css =
  styles + '\n' + (await readFile(file('styles/workbench.css'), 'utf8'));
await writeFile(
  file('dist/workbench.json'),
  JSON.stringify({body, css, script}),
);
