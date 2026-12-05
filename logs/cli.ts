#!/usr/bin/env node
import { command } from './command.js'

const { code, out, err } = await command(process.argv.slice(2), { env: process.env })
for (const line of out) process.stdout.write(`${line}\n`)
for (const line of err) process.stderr.write(`${line}\n`)
process.exitCode = code
