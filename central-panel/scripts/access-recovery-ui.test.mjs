import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
const code=await fs.readFile(new URL('../desk/static/desk/panel.js',import.meta.url),'utf8');
const now=Date.parse('2026-11-26T18:00:00Z');
const context={Date:class extends Date {static now(){return now;}},Math,
 e:value=>String(value).replaceAll('<','&lt;').replaceAll('>','&gt;'),when:value=>value,
 number:String,badge:value=>`[${value}]`};
vm.createContext(context);
vm.runInContext(code.slice(code.indexOf('function recoveryTimer('),code.indexOf('function collectors()')),context);
vm.runInContext(code.slice(code.indexOf('function collectorCard('),code.indexOf('function runTable(')),context);
const source={slug:'indigo',name:'IndiGo',auto_recover:true,live_enabled:true,
 paused_reason:'ACCESS_DENIED',recovery_next_at:new Date(now+300000).toISOString(),quotes:0};
test('all five collectors show a five-minute automatic timer',()=>{
 for(const slug of ['akasa','airindia','indigo','express','spicejet']){
  const value={...source,slug};
  assert.equal(context.recoveryTimer(value),'Automatic check in 5:00');
  assert.match(context.collectorCard(value),/Automatic check in 5:00/);
  assert.match(context.recoveryNotice(value),/five-minute cooldown/);
 }
});
test('expired timers show ready, and active checks show running',()=>{
 assert.equal(context.recoveryTimer({...source,recovery_next_at:new Date(now-1).toISOString()}),'Automatic check ready');
 assert.equal(context.recoveryTimer({...source,recovery_check_running:true}),'Automatic access check running');
});
test('automatic cooldown still lets the user pause the collector',()=>{
 const html=context.collectorControls(source);
 assert.match(html,/data-enabled="false"/);assert.match(html,/Pause collector/);
 assert.doesNotMatch(html,/Resume collector/);
});
test('automatic recovery can be disabled and source names stay escaped',()=>{
 assert.match(context.collectorControls({...source,auto_recover:false}),/Resume collector/);
 const html=context.recoveryNotice({...source,name:'<script>'});
 assert.doesNotMatch(html,/<script>/);assert.match(html,/&lt;script&gt;/);
});
