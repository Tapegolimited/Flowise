import DOMPurify from 'dompurify'
import { Marked } from 'marked'

// Only new operator-generated instructions on the variable-enabled canvas pass here.
// Use a private converter so other editors cannot change its options.
const markdown = new Marked({ gfm: true, async: false })
const allowed = [
    'p',
    'br',
    'hr',
    'strong',
    'em',
    'del',
    's',
    'b',
    'i',
    'u',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'ol',
    'ul',
    'li',
    'a',
    'pre',
    'code',
    'blockquote',
    'table',
    'thead',
    'tbody',
    'tr',
    'th',
    'td',
    'input',
    'span',
    'div'
]
export function generatedInstructionHtml(value) {
    if (typeof value !== 'string') throw new TypeError('Expected a generated instruction')
    const fragment = DOMPurify.sanitize(markdown.parse(value), {
        RETURN_DOM_FRAGMENT: true,
        ALLOWED_TAGS: allowed,
        ALLOWED_ATTR: ['href', 'title', 'start', 'align', 'type', 'disabled', 'checked'],
        ALLOW_DATA_ATTR: false,
        ALLOW_ARIA_ATTR: false
    })
    for (const field of fragment.querySelectorAll('input')) {
        if (field.type !== 'checkbox') field.remove()
        else field.disabled = true
    }
    const container = document.createElement('div')
    container.append(fragment)
    return container.innerHTML.trim()
}
