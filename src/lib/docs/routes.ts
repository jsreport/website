import * as fs from 'fs'
import * as path from 'path'
import marked from 'marked'
import Prism from 'prismjs'
import languages from 'prism-languages'
import pullDocs from './pull'
import cheerio from 'cheerio'

function fixDocsVersion(html, req) {
    // remove BOM
    html = html.charCodeAt(0) === 0xfeff ? html.slice(1) : html
    const version = req.query.version || "latest"
    const $ = cheerio.load(html)

    function fixUrl(url, version) {
        const base = url.split('?')[0].split('#')[0]
        const hash = url.split('#')[1]
        const search = version !== 'latest' ? '?version=' + version : ''
        return base + search + (hash ? '#' + hash : '')
    }

    $('a').each((index, a) => {
        const a$ = $(a)
        const href = a$.attr('href')
        if (href && href.indexOf('/learn') > -1) {
            a$.attr('href', fixUrl(href, version))
        }
    })

    $('img').each((index, img) => {
        const img$ = $(img)
        const src = img$.attr('src')
        if (src && src.indexOf('/learn') > -1) {
            img$.attr('src', fixUrl(src, version))
        }
    })

    return $.html()
}

let cache = {}

let versions = ['latest']
let refreshInProgress: Promise<void>

function highlight(code, lang, callback) {
    try {
        return callback(null, Prism.highlight(code, languages[lang]));
    } catch (err) {
        callback(err)
    }
}

export function extensions(req, res, next) {
    const version = req.query.version || "latest"
    res.render(`learn/docs/${version}/pages/extensions`, { learn: true, versions, version }, (err, html) => {
        if (err) {
            return next(err)
        }
        res.send(fixDocsVersion(html, req))
    })
};

export function dotnet(req, res, next) {
    const version = req.query.version || "latest"
    res.render(`learn/docs/${version}/pages/dotnet`, { learn: true, versions, version }, (err, html) => {
        if (err) {
            return next(err)
        }
        res.send(fixDocsVersion(html, req))
    })
};

export function recipes(req, res, next) {
    const version = req.query.version || "latest"
    res.render(`learn/docs/${version}/pages/recipes`, { learn: true, versions, version }, (err, html) => {
        if (err) {
            return next(err)
        }
        res.send(fixDocsVersion(html, req))
    })
};

export function nodejs(req, res, next) {
    const version = req.query.version || "latest"
    res.render(`learn/docs/${version}/pages/nodejs`, { learn: true, versions, version }, (err, html) => {
        if (err) {
            return next(err)
        }
        res.send(fixDocsVersion(html, req))
    })
};

export function engines(req, res, next) {
    const version = req.query.version || "latest"
    res.render(`learn/docs/${version}/pages/engines`, { learn: true, versions, version }, (err, html) => {
        if (err) {
            return next(err)
        }
        res.send(fixDocsVersion(html, req))
    })
};

export function learn(req, res, next) {
    const version = req.query.version || "latest"
    res.render(`learn/docs/${version}/pages/learn`, { learn: true, versions, version, title: 'Learn jsreport' }, (err, html) => {
        if (err) {
            return next(err)
        }
        res.send(fixDocsVersion(html, req))
    })
};

export function staticResources(req, res) {
    const version = req.query.version || "latest"
    const filePath = `views/learn/docs/${version}/static-resources/${req.params.file}`
    res.sendfile(filePath)
};


export function refresh(prepareBlog: (latestDirectory: string) => Promise<() => void>) {
    if (!refreshInProgress) {
        refreshInProgress = pullDocs(undefined, prepareBlog).then((updatedVersions) => {
            versions = updatedVersions
            cache = {}
        }).finally(() => {
            refreshInProgress = undefined
        })
    }
    return refreshInProgress
}

type TocEntry = {
    anchor: string
    level: number
    text: string
}

function renderTocLinks(entries: TocEntry[]) {
    const collapsible = entries.length > 10
    let index = 0

    function renderEntries(parentLevel: number): string {
        let links = ''

        while (index < entries.length && entries[index].level > parentLevel) {
            const chapterId = 'doc-toc-chapter-' + index
            const entry = entries[index++]
            const children = collapsible ? renderEntries(entry.level) : ''
            const linkId = children ? ` id="${chapterId}"` : ''
            const link = `<a class="doc-toc-link doc-toc-level-${entry.level}" href="#${entry.anchor}"${linkId}>${entry.text}</a>`

            if (children) {
                links += `<div class="doc-toc-branch">
                    ${link}
                    <details>
                        <summary aria-label="Subsections" aria-describedby="${chapterId}"></summary>
                        <div class="doc-toc-subsections">${children}</div>
                    </details>
                </div>`
            } else {
                links += link
            }
        }

        return links
    }

    return renderEntries(0)
}

export function doc(req, res, next) {
    const version = req.query.version || "latest"

    if (cache[req.params.doc + '-' + version]) {
        return res.send(cache[req.params.doc + '-' + version])
    }

    const docsTitlesPath = path.join(process.cwd(), "views", "learn", "docs", version, "docs", "docs.json");
    const docs = JSON.parse(fs.readFileSync(docsTitlesPath).toString())
    const filePath = path.join(process.cwd(), "views", "learn", "docs", version, "docs", req.params.doc + ".md");
    if (!fs.existsSync(filePath) || !docs[req.params.doc]) {
        return res.status(404).render("404");
    }

    fs.readFile(filePath, 'utf8', function (err, content) {
        if (content.charAt(0) === '\uFEFF')
            content = content.substr(1);
        const toc: TocEntry[] = []
        const headingAnchors = new Set<string>()
        var renderer = (function () {
            var renderer = new marked.Renderer();
            renderer.heading = function (text, level, raw) {
                const baseAnchor = this.options.headerPrefix + raw.toLowerCase().replace(/[^\w]+/g, '-')
                let anchor = baseAnchor
                for (let suffix = 2; headingAnchors.has(anchor); suffix++) {
                    anchor = baseAnchor + '-' + suffix
                }
                headingAnchors.add(anchor)
                toc.push({
                    anchor: anchor,
                    level: level,
                    text: text
                });
                return '<h'
                    + level
                    + ' id="'
                    + anchor
                    + '">'
                    + text
                    + '</h'
                    + level
                    + '>\n';
            };

            return renderer;
        })();

        marked(content, { renderer: renderer, highlight: highlight }, function (err, html) {
            html = fixDocsVersion(html, req)

            let tocHTML = ''

            if (toc.length > 3 && req.params.doc !== 'faq' && req.params.doc !== 'online-faq') {
                tocHTML += '<nav class="doc-toc" aria-labelledby="doc-toc-title">';
                tocHTML += '<h3 id="doc-toc-title">Table of contents</h3>';
                tocHTML += '<div class="doc-toc-links" role="group" aria-labelledby="doc-toc-title" tabindex="0">';
                tocHTML += renderTocLinks(toc.filter(entry => entry.level <= 3))
                tocHTML += '</div></nav>';
            }

            res.render(`learn/docs/${version}/pages/doc`, {
                title: docs[req.params.doc],
                content: tocHTML + html,
                url: "https://jsreport.net" + req.url,
                id: req.params.doc,
                learn: true,
                linkDocCss: true,
                versions,
                version
            }, (err, html) => {
                if (err) {
                    return next(err)
                }
                html = fixDocsVersion(html, req)
                cache[req.params.doc + '-' + version] = html;
                return res.send(html)
            });
        });
    });
};
