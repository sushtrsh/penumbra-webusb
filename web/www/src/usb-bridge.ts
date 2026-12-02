/*
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * SPDX-FileCopyrightText: 2025-2026 Shomy
 */
export const COMMAND_BYTES = 64 * 1024;
export const DATA_BYTES = 1024 * 1024;
export const COMMAND_WORDS = 16;
export const CONTROL_WORDS = 4;
export const DATA_OFFSET = (CONTROL_WORDS + COMMAND_WORDS) * 4;
export const ERROR_TIMEOUT = -2;
export const ERROR_NOT_OPEN = -3;
export const ERROR_CLOSED = -4;

export enum Command { NONE, FIND, OPEN, CLOSE, REENUMERATE, READ, WRITE, FLUSH, CTRL_OUT, CTRL_IN, GET_BAUD, GET_NAME, SET_TIMEOUT, GET_TIMEOUT, GET_CONN, SET_CONN, SLEEP, FILE_WRITE, FILE_READ, FILE_SELECT, PROGRESS, FILE_OPEN_WRITE, FILE_CLOSE_WRITE }
export interface SharedBridge { control: Int32Array; words: Int32Array; data: Uint8Array; sab: SharedArrayBuffer }
export function createSharedBridge(): SharedBridge {
  const sab = new SharedArrayBuffer(DATA_OFFSET + DATA_BYTES);
  return { sab, control: new Int32Array(sab, 0, CONTROL_WORDS), words: new Int32Array(sab, 16, COMMAND_WORDS), data: new Uint8Array(sab, DATA_OFFSET) };
}

const knownPorts: [number, number, number][] = [
  [0x0e8d,0x0003,0],[0x0e8d,0x6000,1],[0x0e8d,0x2000,1],[0x0e8d,0x2001,2],
  [0x0e8d,0x20ff,1],[0x0e8d,0x3000,1],[0x1004,0x6000,1],[0x22d9,0x0006,1],
  [0x0fce,0xf200,0],[0x0fce,0xd1e9,0],[0x0fce,0xd1e2,0],[0x0fce,0xd1ec,0],[0x0fce,0xd1dd,0],
];
export function classifyConnection(vid: number, pid: number): number { return knownPorts.find(([v,p])=>v===vid&&p===pid)?.[2] ?? 1; }
export function blockingSleep(ms: number): void { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,Math.max(0,ms)); }

export class UsbIo {
  private carry: number[] = [];
  private pending?: Promise<number[]>;
  private timeoutMs = 1000;
  constructor(private readonly dev: any, private readonly epIn: number, private readonly epOut: number, private readonly packetSize: number) {}
  private readPacket(): Promise<number[]> {
    if (!this.pending) this.pending = this.dev.transferIn(this.epIn, this.packetSize).then((r:any) => {
      if (r.status !== 'ok') throw new Error(`USB IN ${r.status}`);
      return r.data ? Array.from(new Uint8Array(r.data.buffer,r.data.byteOffset,r.data.byteLength)) : [];
    });
    return this.pending!;
  }
  async readInto(dest: Uint8Array): Promise<number> {
    let filled=0;
    while(filled<dest.length) {
      if(!this.carry.length) {
        const current=this.readPacket();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const packet=await Promise.race([current,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Object.assign(new Error('USB timeout'),{code:ERROR_TIMEOUT})),this.timeoutMs);})]);
          if(this.pending===current) this.pending=undefined;
          if(packet.length) this.carry.push(...packet);
          // ZLP is not EOF. Continue waiting until data arrives or timeout.
        } finally { if(timer) clearTimeout(timer); }
      }
      if(this.carry.length) { const n=Math.min(dest.length-filled,this.carry.length); dest.set(this.carry.splice(0,n),filled); filled+=n; }
    }
    return filled;
  }
  async writeFrom(data: Uint8Array): Promise<void> {
    for(let at=0;at<data.length;at+=DATA_BYTES) {
      const chunk=data.subarray(at,Math.min(data.length,at+DATA_BYTES));
      const r=await this.dev.transferOut(this.epOut,chunk);
      if(r.status!=='ok'||r.bytesWritten!==chunk.length) throw new Error('USB OUT incomplete');
    }
  }
  setTimeout(ms:number):void { this.timeoutMs=Math.max(1,ms); }
  get pendingInput():boolean { return this.pending!==undefined; }
}

export async function runBridgeTests():Promise<void> {
  const zlpDev:any={calls:0,transferIn:async()=>({status:'ok',data:++zlpDev.calls===1?null:new DataView(Uint8Array.from([0x41]).buffer)})};
  const zlp=new UsbIo(zlpDev,1,2,8), one=new Uint8Array(1); await zlp.readInto(one);
  if(one[0]!==0x41||zlpDev.calls!==2) throw Error('ZLP test failed');
  let release!:(b:number[])=>void; const delayed=new Promise<number[]>(r=>release=r);
  const delayedDev:any={calls:0,transferIn:()=>{delayedDev.calls++;return delayed.then(b=>({status:'ok',data:new DataView(Uint8Array.from(b).buffer)}));}};
  const delayedIo=new UsbIo(delayedDev,1,2,8); delayedIo.setTimeout(5);
  let timed=false; try{await delayedIo.readInto(new Uint8Array(1));}catch(e:any){timed=e.code===ERROR_TIMEOUT;}
  if(!timed) throw Error('timeout test failed'); release([0x42]); delayedIo.setTimeout(100);
  const late=new Uint8Array(1); await delayedIo.readInto(late); if(late[0]!==0x42||delayedDev.calls!==1) throw Error('pending reuse test failed');
  let first=true; const byteDev:any={transferIn:async(_e:number,n:number)=>{if(!first||n!==8)throw Error('packet-size error');first=false;return{status:'ok',data:new DataView(Uint8Array.from([0x43,0x44]).buffer)};}};
  const byteIo=new UsbIo(byteDev,1,2,8), a=new Uint8Array(1),b=new Uint8Array(1);await byteIo.readInto(a);await byteIo.readInto(b);if(a[0]!==0x43||b[0]!==0x44)throw Error('one-byte carry test failed');
  let written=0; const writeDev:any={transferOut:async(_e:number,d:Uint8Array)=>{written+=d.length;return{status:'ok',bytesWritten:d.length};}};
  await new UsbIo(writeDev,1,2,64).writeFrom(Uint8Array.from({length:200000},(_,i)=>i&255)); if(written!==200000)throw Error('large-write test failed');
}
