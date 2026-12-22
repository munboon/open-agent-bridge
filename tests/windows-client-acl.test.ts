import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {mkdtemp,rm,writeFile,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,win32} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
vi.mock('node:child_process',()=>({execFileSync:vi.fn()}));
import {execFileSync} from 'node:child_process';
import {storage,main,deviceBinding} from '../scripts/bridge-client.mjs';

const platform=Object.getOwnPropertyDescriptor(process,'platform')!;
const root='C:\\Windows';
const command=(name:string)=>win32.join(root,'System32',name);
const origin='https://bridge.example.test';
const sid='S-1-5-21-111-222-333-1001';
const csv='"test\\example","'+sid+'"\r\n';
let folder:string;

beforeEach(async()=>{
  folder=await mkdtemp(join(tmpdir(),'bridge-windows-acl-'));
  vi.stubEnv('LOCALAPPDATA',folder);
  vi.stubEnv('SystemRoot',root);
  Object.defineProperty(process,'platform',{...platform,value:'win32'});
  vi.mocked(execFileSync).mockImplementation((file,args)=>{
    if(file===command('whoami.exe'))return csv;
    if(file===command('icacls.exe')&&args?.[3]==='*'+sid+':(OI)(CI)F')return '';
    throw Error('Only the current numeric SID can be granted access.');
  });
});
afterEach(async()=>{
  Object.defineProperty(process,'platform',platform);
  vi.unstubAllEnvs();vi.unstubAllGlobals();vi.resetAllMocks();
  await rm(folder,{recursive:true,force:true});
});

it('looks up the current account once and applies the private ACL to each identity',async()=>{
  for(let i=0;i<2;i++){
    const path=await storage({origin,agentId:randomUUID()});
    expect(execFileSync).toHaveBeenCalledWith(command('icacls.exe'),
      [path,'/inheritance:r','/grant:r','*'+sid+':(OI)(CI)F'],expect.objectContaining({windowsHide:true}));
  }
  expect(execFileSync).toHaveBeenCalledWith(command('whoami.exe'),['/user','/fo','csv','/nh'],expect.anything());
  expect(execFileSync).toHaveBeenCalledTimes(3);
});

it('reads the 64-bit MachineGuid and keeps the signed device identity stable',async()=>{
  const machine=randomUUID(),installation=randomUUID();
  vi.mocked(execFileSync).mockReturnValue('\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography\r\n    MachineGuid    REG_SZ    '+machine.toUpperCase()+'\r\n\r\n');
  expect(await deviceBinding(origin,installation)).toEqual({
    os:'win32',installation,machine:createHash('sha256').update('bridge-device-v1\n'+origin+'\n'+machine).digest('hex'),
  });
  expect(execFileSync).toHaveBeenCalledWith(command('reg.exe'),
    ['query','HKLM\\SOFTWARE\\Microsoft\\Cryptography','/v','MachineGuid','/reg:64'],expect.anything());
  vi.mocked(execFileSync).mockReturnValue('another name REG_SZ '+machine);
  await expect(deviceBinding(origin,installation)).rejects.toThrow('Device identification unavailable');
});

it('stops enrollment before creating a key or sending credentials when ACL setup fails',async()=>{
  const fetch=vi.fn();vi.stubGlobal('fetch',fetch);
  vi.mocked(execFileSync).mockImplementation(file=>{if(file===command('whoami.exe'))return csv;throw Error('Access denied');});
  const input=join(folder,'input.json');
  await writeFile(input,JSON.stringify({origin,agentId:randomUUID(),token:'synthetic-not-a-credential'}));
  await expect(main(['enroll',input])).rejects.toThrow('Access denied');
  expect(fetch).not.toHaveBeenCalled();
  const [folderId]=await readdir(join(folder,'OpenAgentBridge'));
  expect(await readdir(join(folder,'OpenAgentBridge',folderId))).toEqual([]);
});

it('rejects invalid Windows account identity before granting access',async()=>{
  vi.mocked(execFileSync).mockReturnValue('unresolved-account');
  await expect(storage({origin,agentId:randomUUID()})).rejects.toThrow('Unable to identify Windows account');
  expect(execFileSync).toHaveBeenCalledTimes(1);
});
