import { posix } from 'node:path'

export const BASE = '/oss-adonisjs-duplicate-request-guard/'
export const SITE_URL = `https://kevinjohn.github.io${BASE}`
export const repository = 'https://github.com/Kevinjohn/oss-adonisjs-duplicate-request-guard'

// Keep TypeDoc's case-sensitive symbol names. A module named "index" has its own
// index.md below the API index, and Astro strips a trailing /index from routes.
export function pageId(source) {
  return (
    source
      .replace(/\/index\/index\.md$/, '/index/module.md')
      .replace(/(^|\/)(README|index)\.md$/, '')
      .replace(/\.md$/, '') || 'index'
  )
}

export function publicUrl({ id, filePath }) {
  if (!id) return SITE_URL
  if (/(^|\/)(README|index)\.md$/.test(filePath)) {
    return SITE_URL + filePath.replace(/[^/]+$/, '')
  }
  return SITE_URL + id + '.html'
}

/** Resolve Markdown relative to its source, before section pages move into their folders. */
export function siteHref(page, href) {
  if (href.startsWith(SITE_URL)) href = href.slice(SITE_URL.length - 1)
  if (href.startsWith(BASE)) href = href.slice(BASE.length - 1)
  if (/^(?:[a-z][a-z\d+.-]*:|#|\/\/|\?)/i.test(href)) return href
  const [path, suffix = ''] = href.split(/(?=[?#])(.+)/)
  const target = posix.normalize(
    path.startsWith('/') ? path.slice(1) : posix.join(posix.dirname(page), path)
  )
  if (target.startsWith('../') || target.startsWith('maintainers/')) {
    return `${repository}/blob/main/${posix.join('docs', target)}${suffix}`
  }
  if (target === '.' || target === './' || !target) return BASE + suffix
  const id = pageId(target.replace(/\/$/, '/index.md'))
  const extension = /\.[^/]+$/.test(target) && !target.endsWith('.md') ? '' : '.html'
  return BASE + (id === 'index' ? '' : id + extension) + suffix
}
