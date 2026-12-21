import { posix } from 'node:path'

export const repository = 'https://github.com/Kevinjohn/oss-adonisjs-duplicate-request-guard'

/** Rewrite documentation links to tracked repository files as GitHub source links. */
export function registerGitHubLinkRewriter(md: any) {
  md.core.ruler.push('github_links', (state: any) => {
    const page: string = state.env.relativePath ?? ''
    for (const block of state.tokens) {
      for (const token of block.children ?? []) {
        if (token.type !== 'link_open') continue
        const href: string = token.attrGet('href') ?? ''
        if (/^(?:[a-z][a-z\d+.-]*:|#|\/)/i.test(href)) continue
        const [path, hash] = href.split('#')
        const target = posix.normalize(posix.join('docs', posix.dirname(page), path))
        if (!target.startsWith('docs/'))
          token.attrSet('href', `${repository}/blob/main/${target}${hash ? `#${hash}` : ''}`)
      }
    }
  })
}
