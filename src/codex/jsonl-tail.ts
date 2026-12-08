import { Buffer } from 'node:buffer'
// @env node
import fs from 'node:fs'

export interface JsonlReadResult {
  lines: string[]
  reset: boolean
}

const READ_CHUNK_BYTES = 1024 * 1024
const FIRST_LINE_MAX_BYTES = 4 * 1024 * 1024

export function readFirstLine(filePath: string): string | null {
  const descriptor = fs.openSync(filePath, 'r')
  try {
    const chunks: Buffer[] = []
    let total = 0
    let position = 0
    while (total < FIRST_LINE_MAX_BYTES) {
      const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, FIRST_LINE_MAX_BYTES - total))
      const bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, position)
      if (bytesRead === 0) {
        break
      }
      const chunk = buffer.subarray(0, bytesRead)
      const newline = chunk.indexOf(10)
      if (newline >= 0) {
        chunks.push(chunk.subarray(0, newline))
        return Buffer.concat(chunks).toString('utf8').replace(/\r$/, '')
      }
      chunks.push(chunk)
      total += bytesRead
      position += bytesRead
    }
    return chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : null
  }
  finally {
    fs.closeSync(descriptor)
  }
}

export class JsonlTail {
  private offset = 0
  private remainder: Buffer[] = []
  private inode: number | null = null

  reset(): void {
    this.offset = 0
    this.remainder = []
    this.inode = null
  }

  /** Start the next read at an explicit byte offset (used for a fast tail). */
  seek(offset: number): void {
    this.offset = Math.max(0, offset)
    this.remainder = []
  }

  /**
   * Read appended lines incrementally and hand each complete line to onLine.
   * Reading in bounded chunks keeps a large first read from allocating the
   * whole rollout in one buffer; the pending bytes stay a Buffer so a UTF-8
   * character split across reads is decoded only after its final byte arrives.
   */
  readEach(
    filePath: string,
    onLine: (line: string) => void,
    onReset?: () => void,
  ): { reset: boolean } {
    const stat = fs.statSync(filePath)
    const replaced = this.inode !== null && stat.ino !== this.inode
    const truncated = stat.size < this.offset
    const reset = replaced || truncated
    if (reset) {
      this.offset = 0
      this.remainder = []
      onReset?.()
    }
    this.inode = stat.ino

    if (stat.size === this.offset) {
      return { reset }
    }

    const emitLine = (line: Buffer): void => {
      const length = line.length > 0 && line[line.length - 1] === 13 ? line.length - 1 : line.length
      if (length > 0) {
        onLine(line.subarray(0, length).toString('utf8'))
      }
    }

    const descriptor = fs.openSync(filePath, 'r')
    try {
      let position = this.offset
      let pending = this.remainder
      while (position < stat.size) {
        const length = Math.min(READ_CHUNK_BYTES, stat.size - position)
        const buffer = Buffer.allocUnsafe(length)
        const bytesRead = fs.readSync(descriptor, buffer, 0, length, position)
        if (bytesRead <= 0) {
          break
        }
        position += bytesRead
        const chunk = buffer.subarray(0, bytesRead)
        let start = 0
        while (start < chunk.length) {
          const newline = chunk.indexOf(10, start)
          if (newline < 0) {
            pending.push(chunk.subarray(start))
            break
          }
          if (pending.length > 0) {
            pending.push(chunk.subarray(start, newline))
            const line = Buffer.concat(pending)
            pending = []
            emitLine(line)
          }
          else {
            emitLine(chunk.subarray(start, newline))
          }
          start = newline + 1
        }
      }
      this.offset = position
      this.remainder = pending
      return { reset }
    }
    finally {
      fs.closeSync(descriptor)
    }
  }

  /**
   * Compatibility wrapper for callers that need all lines at once.
   * Production consumers should prefer readEach() to avoid holding the file.
   */
  read(filePath: string): JsonlReadResult {
    const lines: string[] = []
    const result = this.readEach(filePath, line => lines.push(line))
    return { lines, reset: result.reset }
  }
}
