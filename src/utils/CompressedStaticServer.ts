import express = require('express')
import fs = require('fs-extra')
import path = require('path')
import zlib = require('zlib')
import Logger from './Logger'

/**
 * The dashboard frontend is a prebuilt artifact (dist-frontend) served by
 * Express without any compression when accessed directly on the admin port.
 * Precompressing the text assets once at startup and serving the compressed
 * siblings cuts the multi-megabyte main bundle to a fraction of its size on
 * the critical path of the first load.
 */

const COMPRESSIBLE_EXTENSIONS = [
    '.js',
    '.css',
    '.html',
    '.svg',
    '.json',
    '.txt',
]

// Files smaller than this are not worth a sibling; the compression overhead
// and the extra fs lookups outweigh the byte savings.
const MIN_SIZE_BYTES = 1024

const brotliCompress = (buffer: Buffer) =>
    new Promise<Buffer>((resolve, reject) => {
        zlib.brotliCompress(
            buffer,
            {
                params: {
                    [zlib.constants.BROTLI_PARAM_QUALITY]:
                        zlib.constants.BROTLI_MAX_QUALITY,
                    [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buffer.length,
                },
            },
            (err, result) => (err ? reject(err) : resolve(result))
        )
    })

const gzipCompress = (buffer: Buffer) =>
    new Promise<Buffer>((resolve, reject) => {
        zlib.gzip(
            buffer,
            { level: zlib.constants.Z_BEST_COMPRESSION },
            (err, result) => (err ? reject(err) : resolve(result))
        )
    })

async function listFilesRecursively(dir: string): Promise<string[]> {
    const entries = await fs.readdir(dir, { withFileTypes: true })
    const files: string[] = []
    for (const entry of entries) {
        const fullPath = path.join(dir, entry.name)
        if (entry.isDirectory()) {
            files.push(...(await listFilesRecursively(fullPath)))
        } else if (entry.isFile()) {
            files.push(fullPath)
        }
    }
    return files
}

async function ensureSibling(
    sourcePath: string,
    siblingPath: string,
    compress: (buffer: Buffer) => Promise<Buffer>
) {
    const sourceStat = await fs.stat(sourcePath)
    try {
        const siblingStat = await fs.stat(siblingPath)
        if (siblingStat.mtimeMs >= sourceStat.mtimeMs) {
            return // sibling is current
        }
    } catch {
        // sibling does not exist yet
    }
    const compressed = await compress(await fs.readFile(sourcePath))
    // Only keep the sibling when it actually saves bytes.
    if (compressed.length < sourceStat.size) {
        await fs.writeFile(siblingPath, compressed)
    }
}

/**
 * Generate .br and .gz siblings for compressible static files under rootDir.
 * Runs asynchronously; serving falls back to the original file until the
 * siblings exist.
 */
export async function precompressStaticAssets(rootDir: string): Promise<void> {
    if (!(await fs.pathExists(rootDir))) {
        return
    }
    const files = await listFilesRecursively(rootDir)
    for (const filePath of files) {
        const ext = path.extname(filePath).toLowerCase()
        if (!COMPRESSIBLE_EXTENSIONS.includes(ext)) {
            continue
        }
        try {
            const stat = await fs.stat(filePath)
            if (stat.size < MIN_SIZE_BYTES) {
                continue
            }
            await ensureSibling(filePath, `${filePath}.br`, brotliCompress)
            await ensureSibling(filePath, `${filePath}.gz`, gzipCompress)
        } catch (err) {
            Logger.e(err)
        }
    }
}

function encodingsAccepted(req: express.Request): string[] {
    const header = req.headers['accept-encoding']
    const raw = Array.isArray(header) ? header.join(',') : header || ''
    return raw
        .split(',')
        .map((it) => it.split(';')[0].trim().toLowerCase())
        .filter((it) => !!it)
}

/**
 * Express middleware that rewrites requests for static files to their
 * precompressed .br/.gz siblings when the client accepts the encoding.
 * Must be mounted immediately before the express.static for rootDir.
 */
export function serveCompressedSiblings(rootDir: string) {
    return function (
        req: express.Request,
        res: express.Response,
        next: express.NextFunction
    ) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            next()
            return
        }

        let pathname = (req.url.split('?')[0] || '').split('#')[0]
        if (pathname.endsWith('/')) {
            pathname = `${pathname}index.html`
        }
        const ext = path.extname(pathname).toLowerCase()
        if (!COMPRESSIBLE_EXTENSIONS.includes(ext)) {
            next()
            return
        }

        const filePath = path.join(rootDir, pathname)
        // Never allow the resolved path to escape the static root.
        if (!filePath.startsWith(rootDir + path.sep)) {
            next()
            return
        }

        const accepted = encodingsAccepted(req)
        const candidates: { suffix: string; encoding: string }[] = []
        if (accepted.includes('br')) {
            candidates.push({ suffix: '.br', encoding: 'br' })
        }
        if (accepted.includes('gzip')) {
            candidates.push({ suffix: '.gz', encoding: 'gzip' })
        }

        for (const candidate of candidates) {
            if (fs.pathExistsSync(filePath + candidate.suffix)) {
                req.url = `${pathname}${candidate.suffix}${req.url.substring(
                    pathname.length
                )}`
                res.setHeader('Content-Encoding', candidate.encoding)
                res.setHeader('Vary', 'Accept-Encoding')
                // express.static would derive the type from the sibling
                // extension; pin it to the original file's type instead.
                res.type(ext)
                break
            }
        }

        next()
    }
}
