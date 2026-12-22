#!/usr/bin/env node
import { classifySavedFare } from '../src/cabin-fares.mjs';
let input = '';
for await (const chunk of process.stdin) input += chunk;
const records = JSON.parse(input);
if (!Array.isArray(records)) throw new Error('Expected cabin classification records');
const cache = new Map();
const output = [];
for (const record of records) {
  try { output.push({ id: record.id, ...await classifySavedFare(record.directory, record.fare, cache) }); }
  catch (error) { output.push({ id: record.id, error: error.message }); }
}
await new Promise((resolve, reject) => process.stdout.write(JSON.stringify(output), error => error ? reject(error) : resolve()));
