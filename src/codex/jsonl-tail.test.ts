import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { JsonlTail } from './jsonl-tail.js'

const directories: string[] = []

function temporaryFile(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-jsonl-'))
  directories.push(directory)
  return path.join(directory, 'rollout.jsonl')
}

afterEach(() => {
  directories.splice(0).forEach(directory => fs.rmSync(directory, { recursive: true, force: true }))
})

describe('jsonl tail', () => {
  it('emits appended lines incrementally and preserves partial lines', () => {
    const file = temporaryFile()
    fs.writeFileSync(file, '{"a":1}\n{"b"')
    const tail = new JsonlTail()
    const first: string[] = []
    expect(tail.readEach(file, line => first.push(line))).toEqual({ reset: false })
    expect(first).toEqual(['{"a":1}'])

    fs.appendFileSync(file, ':2}\n')
    const second: string[] = []
    tail.readEach(file, line => second.push(line))
    expect(second).toEqual(['{"b":2}'])
  })

  it('decodes a multi-byte character split across reads', () => {
    const file = temporaryFile()
    const line = `${JSON.stringify({ message: '中文测试' })}\n`
    const bytes = Buffer.from(line, 'utf8')
    const splitAt = bytes.indexOf(Buffer.from('中', 'utf8')) + 1
    fs.writeFileSync(file, bytes.subarray(0, splitAt))
    const tail = new JsonlTail()
    const chunks: string[] = []
    tail.readEach(file, value => chunks.push(value))
    expect(chunks).toEqual([])

    fs.appendFileSync(file, bytes.subarray(splitAt))
    tail.readEach(file, value => chunks.push(value))
    expect(chunks).toEqual([JSON.stringify({ message: '中文测试' })])
  })

  it('streams a line larger than one read chunk without losing bytes', () => {
    const file = temporaryFile()
    const payload = 'x'.repeat(2 * 1024 * 1024 + 17)
    fs.writeFileSync(file, `${JSON.stringify({ payload })}\n`)
    const tail = new JsonlTail()
    const lines: string[] = []
    tail.readEach(file, line => lines.push(line))
    expect(lines).toHaveLength(1)
    expect((JSON.parse(lines[0]) as { payload: string }).payload).toBe(payload)
  })

  it('resets state and parser offsets when the file is truncated', () => {
    const file = temporaryFile()
    fs.writeFileSync(file, '{"one":1}\n{"two":2}\n')
    const tail = new JsonlTail()
    const lines: string[] = []
    let resets = 0
    tail.readEach(file, line => lines.push(line), () => {
      resets += 1
    })
    expect(lines).toHaveLength(2)
    expect(resets).toBe(0)

    fs.writeFileSync(file, '{"three":3}\n')
    lines.length = 0
    expect(tail.readEach(file, line => lines.push(line), () => {
      resets += 1
    })).toEqual({ reset: true })
    expect(lines).toEqual(['{"three":3}'])
    expect(resets).toBe(1)
  })
})
