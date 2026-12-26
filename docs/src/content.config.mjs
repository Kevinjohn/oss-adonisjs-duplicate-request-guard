import { readFileSync } from 'node:fs'
import { docsSchema } from '@astrojs/starlight/schema'
import { defineCollection } from 'astro:content'
import { glob } from 'astro/loaders'
import { pageId } from './site.mjs'

export const collections = {
  docs: defineCollection({
    loader: glob({
      base: '.',
      pattern: [
        '**/*.md',
        '!maintainers/**',
        '!src/**',
        '!dist/**',
        '!public/**',
        '!node_modules/**',
      ],
      // GitHub and TypeDoc use a Markdown heading instead of YAML frontmatter.
      generateId({ entry, base, data }) {
        const source = readFileSync(new URL(entry, base), 'utf8')
        const title = source.match(/^# (.+)$/m)?.[1]
        if (!title) throw new Error(`Missing page title in ${entry}`)
        data.title = title.replaceAll('\\_', '_').replaceAll('`', '')
        if (entry.startsWith('reference/api/')) data.editUrl = false
        return pageId(entry)
      },
    }),
    schema: docsSchema(),
  }),
}
