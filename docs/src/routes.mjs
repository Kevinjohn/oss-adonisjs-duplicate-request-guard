import { spawnSync } from 'node:child_process'
import { defineRouteMiddleware } from '@astrojs/starlight/route-data'
import { BASE, publicUrl } from './site.mjs'

export const onRequest = defineRouteMiddleware(({ locals }) => {
  const route = locals.starlightRoute
  const url = publicUrl(route.entry)
  // Starlight looks up dates under src/content/docs. Our guides live directly under docs.
  if (route.editUrl) {
    const { stdout, status } = spawnSync(
      'git',
      ['log', '-1', '--format=%ct', '--', `docs/${route.entry.filePath}`],
      { encoding: 'utf8' }
    )
    if (status === 0 && stdout.trim()) route.lastUpdated = new Date(Number(stdout) * 1000)
  }
  for (const { attrs } of route.head) {
    if (attrs?.rel === 'canonical') attrs.href = url
    if (attrs?.property === 'og:url') attrs.content = url
    if (attrs?.rel === 'sitemap') attrs.href = BASE + 'sitemap.xml'
  }
})
