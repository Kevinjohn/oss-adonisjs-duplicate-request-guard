import { defineConfig } from 'vitepress'
import { registerGitHubLinkRewriter, repository } from './github_links.ts'
import { nav, sidebar } from './navigation.ts'

export default defineConfig({
  srcDir: 'docs',
  outDir: 'docs/.vitepress/dist',
  cacheDir: 'docs/.vitepress/cache',
  title: 'Request Deduplication',
  description:
    'Transactional request deduplication for AdonisJS 7 and Lucid 22 on SQLite and PostgreSQL',
  base: '/oss-adonisjs-duplicate-request-guard/',
  cleanUrls: true,
  lastUpdated: true,
  rewrites: { 'README.md': 'index.md', 'reference/README.md': 'reference/index.md' },
  markdown: { config: registerGitHubLinkRewriter },
  transformPageData(pageData) {
    if (pageData.relativePath.startsWith('reference/api/')) pageData.frontmatter.editLink = false
  },
  themeConfig: {
    search: { provider: 'local' },
    socialLinks: [{ icon: 'github', link: repository }],
    editLink: { pattern: `${repository}/edit/main/docs/:path` },
    nav,
    sidebar,
  },
})
