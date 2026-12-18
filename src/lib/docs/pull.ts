import path from 'path'
import fs from 'fs'
import git from 'isomorphic-git'
import http from 'isomorphic-git/http/node'
import fsExtra from 'fs-extra'
import versionSort from 'version-sort'
import * as logger from '../utils/logger'

export default async function pull(
    docsPath = 'views/learn/docs',
    prepareBlog?: (latestDirectory: string) => Promise<() => void>
) {
    const fullDocsPath = path.resolve(docsPath)
    const parent = path.dirname(fullDocsPath)
    fs.mkdirSync(parent, { recursive: true })
    const staging = fs.mkdtempSync(path.join(parent, '.docs-'))
    const repo = path.join(staging, 'repo')
    const downloaded = path.join(staging, 'downloaded')
    const previous = path.join(staging, 'previous')
    let keepPrevious = false

    try {
        logger.info('git clone docs')
        await git.clone({ fs, http, dir: repo, url: 'https://github.com/jsreport/docs', ref: 'master' })
        const copyCheckout = (version: string) => fsExtra.copy(repo, path.join(downloaded, version), {
            filter: source => source !== path.join(repo, '.git')
        })
        await copyCheckout('latest')
        const branches = (await git.listBranches({ fs, dir: repo, remote: 'origin' })).filter(b => b !== 'master' && b !== 'HEAD')
        logger.info('git checkout docs')
        for (const branch of branches) {
            await git.checkout({ fs, dir: repo, ref: branch })
            await copyCheckout(branch)
        }

        const publishBlog = await prepareBlog?.(path.join(downloaded, 'latest'))
        if (fs.existsSync(fullDocsPath)) {
            fs.renameSync(fullDocsPath, previous)
            keepPrevious = true
        }
        try {
            fs.renameSync(downloaded, fullDocsPath)
            keepPrevious = false
        } catch (e) {
            if (keepPrevious) {
                fs.renameSync(previous, fullDocsPath)
                keepPrevious = false
            }
            throw e
        }

        publishBlog?.()
        return ['latest', ...[...versionSort(branches)].reverse()]
    } finally {
        if (!keepPrevious) {
            await fs.promises.rm(staging, { recursive: true, force: true }).catch(e => {
                logger.error('Failed to clean up downloaded docs', e)
            })
        }
    }
}
