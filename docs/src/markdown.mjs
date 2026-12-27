import { relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { siteHref } from './site.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))

/** Starlight renders the page title. Keep all other headings and their generated anchors. */
export function siteMarkdown() {
  return (tree, file) => {
    const page = relative(root, file.path).replaceAll('\\', '/')
    const title = tree.children.findIndex((node) => node.type === 'heading' && node.depth === 1)
    if (title !== -1) tree.children.splice(title, 1)
    function rewrite(node) {
      if (node.type === 'link' || node.type === 'definition') node.url = siteHref(page, node.url)
      node.children?.forEach(rewrite)
    }
    rewrite(tree)
  }
}
