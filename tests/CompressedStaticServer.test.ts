import express = require('express')
import fs = require('fs-extra')
import * as http from 'http'
import * as os from 'os'
import * as path from 'path'
import * as zlib from 'zlib'
import {
    precompressStaticAssets,
    serveCompressedSiblings,
} from '../src/utils/CompressedStaticServer'

describe('CompressedStaticServer', () => {
    let rootDir: string

    beforeEach(async () => {
        rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'compressed-static-'))
    })

    afterEach(async () => {
        await fs.remove(rootDir)
    })

    async function writeAsset(relativePath: string, contents: string) {
        const fullPath = path.join(rootDir, relativePath)
        await fs.ensureDir(path.dirname(fullPath))
        await fs.writeFile(fullPath, contents)
        return fullPath
    }

    function request(
        app: express.Express,
        requestPath: string,
        headers: http.OutgoingHttpHeaders
    ): Promise<{
        status: number
        headers: http.IncomingMessage['headers']
        body: Buffer
    }> {
        return new Promise((resolve, reject) => {
            const server = app.listen(0, () => {
                const address = server.address() as { port: number }
                http.get(
                    {
                        host: '127.0.0.1',
                        port: address.port,
                        path: requestPath,
                        headers,
                    },
                    (res) => {
                        const chunks: Buffer[] = []
                        res.on('data', (chunk) => chunks.push(chunk))
                        res.on('end', () => {
                            server.close()
                            resolve({
                                status: res.statusCode || 0,
                                headers: res.headers,
                                body: Buffer.concat(chunks),
                            })
                        })
                    }
                ).on('error', (err) => {
                    server.close()
                    reject(err)
                })
            })
        })
    }

    function createApp() {
        const app = express()
        app.use(serveCompressedSiblings(rootDir))
        app.use(express.static(rootDir))
        return app
    }

    const bigText = 'const someVariable = 1;\n'.repeat(200)

    test('generates brotli and gzip siblings for large text assets', async () => {
        const jsPath = await writeAsset('static/js/main.abc123.js', bigText)
        await precompressStaticAssets(rootDir)

        expect(await fs.pathExists(`${jsPath}.br`)).toBe(true)
        expect(await fs.pathExists(`${jsPath}.gz`)).toBe(true)
        const decompressed = zlib.brotliDecompressSync(
            await fs.readFile(`${jsPath}.br`)
        )
        expect(decompressed.toString()).toBe(bigText)
    })

    test('skips small files and non-compressible extensions', async () => {
        const smallPath = await writeAsset('small.js', 'tiny')
        const pngPath = await writeAsset('image.png', bigText)
        await precompressStaticAssets(rootDir)

        expect(await fs.pathExists(`${smallPath}.br`)).toBe(false)
        expect(await fs.pathExists(`${pngPath}.br`)).toBe(false)
    })

    test('serves the brotli sibling with original content type', async () => {
        await writeAsset('static/js/main.abc123.js', bigText)
        await precompressStaticAssets(rootDir)

        const res = await request(createApp(), '/static/js/main.abc123.js', {
            'accept-encoding': 'gzip, br',
        })

        expect(res.status).toBe(200)
        expect(res.headers['content-encoding']).toBe('br')
        expect(res.headers.vary).toBe('Accept-Encoding')
        expect(res.headers['content-type']).toContain('javascript')
        expect(zlib.brotliDecompressSync(res.body).toString()).toBe(bigText)
    })

    test('falls back to gzip when brotli is not accepted', async () => {
        await writeAsset('static/js/main.abc123.js', bigText)
        await precompressStaticAssets(rootDir)

        const res = await request(createApp(), '/static/js/main.abc123.js', {
            'accept-encoding': 'gzip',
        })

        expect(res.status).toBe(200)
        expect(res.headers['content-encoding']).toBe('gzip')
        expect(zlib.gunzipSync(res.body).toString()).toBe(bigText)
    })

    test('serves the original file when no encoding is accepted', async () => {
        await writeAsset('static/js/main.abc123.js', bigText)
        await precompressStaticAssets(rootDir)

        const res = await request(createApp(), '/static/js/main.abc123.js', {
            'accept-encoding': 'identity',
        })

        expect(res.status).toBe(200)
        expect(res.headers['content-encoding']).toBeUndefined()
        expect(res.body.toString()).toBe(bigText)
    })

    test('serves the original file when no sibling exists', async () => {
        await writeAsset('static/js/main.abc123.js', bigText)
        // no precompression pass

        const res = await request(createApp(), '/static/js/main.abc123.js', {
            'accept-encoding': 'gzip, br',
        })

        expect(res.status).toBe(200)
        expect(res.headers['content-encoding']).toBeUndefined()
        expect(res.body.toString()).toBe(bigText)
    })

    test('does not resolve compressed siblings outside the static root', async () => {
        const outsidePath = path.join(rootDir, '..', 'outside-secret.js')
        await fs.writeFile(outsidePath, bigText)
        try {
            const res = await request(createApp(), '/../outside-secret.js', {
                'accept-encoding': 'gzip, br',
            })
            expect(res.status).toBe(404)
        } finally {
            await fs.remove(outsidePath)
        }
    })
})
