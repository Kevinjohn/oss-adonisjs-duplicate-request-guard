import { globSync, mkdirSync, renameSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pageId } from './site.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))

/** Restore section URLs before Starlight indexes the published files for search. */
export const sections = {
  name: 'section-pages',
  hooks: {
    'astro:build:done': ({ dir }) => {
      const out = fileURLToPath(dir)
      const pages = globSync('**/{README,index}.md', {
        cwd: root,
        exclude: ['maintainers/**', 'node_modules/**', 'dist/**', 'src/**', 'public/**'],
      })
      for (const page of pages) {
        const section = dirname(page)
        if (section === '.') continue
        mkdirSync(join(out, section), { recursive: true })
        renameSync(join(out, pageId(page) + '.html'), join(out, section, 'index.html'))
      }
    },
  },
}
