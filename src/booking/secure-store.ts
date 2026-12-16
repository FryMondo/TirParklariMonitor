import { randomBytes, scryptSync, createCipheriv, createDecipheriv } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { jobSchema, type Job } from './job.js';

const envelope=z.object({version:z.literal(1),salt:z.string(),iv:z.string(),tag:z.string(),ciphertext:z.string()});
const key=(password:string,salt:Buffer)=>scryptSync(password,salt,32,{N:32768,r:8,p:1,maxmem:64*1024*1024});
export async function saveJob(job:Job,password:string,dir='data/booking'):Promise<string> {
  if(password.length<12)throw new Error('Пароль для файлу має містити щонайменше 12 символів.');
  const salt=randomBytes(16),iv=randomBytes(12),secret=key(password,salt);
  try {
    const cipher=createCipheriv('aes-256-gcm',secret,iv),data=Buffer.concat([cipher.update(JSON.stringify(jobSchema.parse(job)),'utf8'),cipher.final()]);
    const encrypted={version:1,salt:salt.toString('base64'),iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),ciphertext:data.toString('base64')};
    await mkdir(dir,{recursive:true,mode:0o700});const path=join(dir,`job-${randomBytes(12).toString('hex')}.json.enc`);
    await writeFile(path,JSON.stringify(encrypted),{flag:'wx',mode:0o600});return path;
  } finally {secret.fill(0);}
}
export async function loadJob(path:string,password:string):Promise<Job> {
  const bytes=await readFile(path);if(bytes.length>65536)throw new Error('Файл завдання завеликий.');
  try {
    const data=envelope.parse(JSON.parse(bytes.toString('utf8'))),salt=Buffer.from(data.salt,'base64'),iv=Buffer.from(data.iv,'base64'),tag=Buffer.from(data.tag,'base64');
    if(salt.length!==16||iv.length!==12||tag.length!==16)throw new Error('Невірна структура');
    const secret=key(password,salt);
    try {const decipher=createDecipheriv('aes-256-gcm',secret,iv);decipher.setAuthTag(tag);return jobSchema.parse(JSON.parse(Buffer.concat([decipher.update(Buffer.from(data.ciphertext,'base64')),decipher.final()]).toString('utf8')));} finally {secret.fill(0);}
  } catch {throw new Error('Не вдалося відкрити завдання: неправильний пароль або пошкоджений файл.');}
}
