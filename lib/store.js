const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

class ConflictError extends Error {
  constructor() { super('Údaje sa medzitým zmenili. Načítajte aktuálnu revíziu a skúste znova.'); this.code = 'CONFLICT'; }
}

// Local development uses the same compare-and-swap contract as Azure Blob Storage.
class FileStore {
  constructor(directory) { this.directory = path.resolve(directory); }
  file(key) {
    if (!/^[a-zA-Z0-9_/-]+$/.test(key) || key.includes('..')) throw new Error('Invalid store key');
    return path.join(this.directory, `${key}.json`);
  }
  async read(key) {
    try { return JSON.parse(fs.readFileSync(this.file(key), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  async write(key, value, expectedEtag = null) {
    const file = this.file(key);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let lock;
    try { lock = fs.openSync(`${file}.lock`, 'wx', 0o600); }
    catch (error) { if (error.code === 'EEXIST') throw new ConflictError(); throw error; }
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      let current = null;
      try { current = JSON.parse(fs.readFileSync(file, 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if ((current?.etag ?? null) !== expectedEtag) throw new ConflictError();
      const record = { etag: randomUUID(), value };
      fs.writeFileSync(temporary, JSON.stringify(record), { mode: 0o600 });
      fs.renameSync(temporary, file);
      return record;
    } finally {
      fs.rmSync(temporary, { force: true });
      fs.closeSync(lock);
      fs.unlinkSync(`${file}.lock`);
    }
  }
  async take(key) {
    const current = await this.read(key);
    if (!current) return null;
    try { await this.write(key, null, current.etag); return current.value; }
    catch (error) { if (error.code === 'CONFLICT') return null; throw error; }
  }
}

class BlobStore {
  constructor(serviceUrl, containerName, credential) {
    const { BlobServiceClient } = require('@azure/storage-blob');
    this.container = new BlobServiceClient(serviceUrl, credential).getContainerClient(containerName);
  }
  blob(key) {
    if (!/^[a-zA-Z0-9_/-]+$/.test(key) || key.includes('..')) throw new Error('Invalid store key');
    return this.container.getBlockBlobClient(`${key}.json`);
  }
  async read(key) {
    try {
      const response = await this.blob(key).download();
      const chunks = [];
      let size = 0;
      for await (const chunk of response.readableStreamBody) {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) throw new Error('Stored record is too large');
        chunks.push(chunk);
      }
      return { etag: response.etag, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
    } catch (error) { if (error.statusCode === 404) return null; throw error; }
  }
  async write(key, value, expectedEtag = null) {
    try {
      const response = await this.blob(key).uploadData(Buffer.from(JSON.stringify(value)), {
        conditions: expectedEtag ? { ifMatch: expectedEtag } : { ifNoneMatch: '*' },
        blobHTTPHeaders: { blobContentType: 'application/json; charset=utf-8' },
      });
      return { etag: response.etag, value };
    } catch (error) { if ([409, 412].includes(error.statusCode)) throw new ConflictError(); throw error; }
  }
  async take(key) {
    const current = await this.read(key);
    if (!current) return null;
    try {
      await this.blob(key).delete({ conditions: { ifMatch: current.etag } });
      return current.value;
    } catch (error) { if ([404, 409, 412].includes(error.statusCode)) return null; throw error; }
  }
}

function createStore(env = process.env) {
  if (env.POLLS_BLOB_SERVICE_URL) {
    if (!env.POLLS_BLOB_CONTAINER) throw new Error('POLLS_BLOB_CONTAINER is required');
    const { DefaultAzureCredential } = require('@azure/identity');
    return new BlobStore(env.POLLS_BLOB_SERVICE_URL, env.POLLS_BLOB_CONTAINER, new DefaultAzureCredential());
  }
  if (env.WEBSITE_SITE_NAME) throw new Error('Azure requires persistent POLLS_BLOB_SERVICE_URL and POLLS_BLOB_CONTAINER');
  return new FileStore(env.POLLS_DATA_DIR || path.join(__dirname, '..', '.local', 'data'));
}

module.exports = { FileStore, BlobStore, ConflictError, createStore };
