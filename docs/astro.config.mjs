import { unified } from '@astrojs/markdown-remark'
import starlight from '@astrojs/starlight'
import { defineConfig, passthroughImageService } from 'astro/config'
import { siteMarkdown } from './src/markdown.mjs'
import { sections } from './src/sections.mjs'
import { sidebar } from './src/sidebar.mjs'
import { BASE, repository, SITE_URL } from './src/site.mjs'

export default defineConfig({
  site: new URL(SITE_URL).origin,
  base: BASE,
  cacheDir: '../node_modules/.astro',
  build: { format: 'file', assets: 'assets' },
  prefetch: false,
  devToolbar: { enabled: false },
  vite: { server: { strictPort: true }, preview: { strictPort: true } },
  image: { service: passthroughImageService() },
  markdown: { processor: unified({ remarkPlugins: [siteMarkdown] }) },
  integrations: [
    sections,
    starlight({
      title: 'Request Deduplication',
      description:
        'Transactional request deduplication for AdonisJS 7 and Lucid 22 on SQLite and PostgreSQL',
      locales: { root: { label: 'English', lang: 'en-GB' } },
      social: [{ icon: 'github', label: 'GitHub', href: repository }],
      editLink: { baseUrl: repository + '/edit/main/docs/' },
      sidebar,
      routeMiddleware: './src/routes.mjs',
      components: { Footer: './src/Footer.astro' },
      markdown: { processedDirs: ['.'] },
    }),
  ],
})
