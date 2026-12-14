import {createServer} from 'node:http';
import {createHash,createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat,mkdir,open,readFile,rename,rm,writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {extname,isAbsolute,join,resolve,sep} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {localDeploymentRoute} from './connect/deployment.mjs';
import {knowledgeRoute} from './knowledge/service.mjs';
import {openLedger,reject} from './ledger.mjs';
import {managedReporting} from './reporting/settings.mjs';
import {enrolledProviders,providerRolePrefix} from './author/providers.mjs';
import {authorEnrollmentRoute,conventionalAuthorDirectory} from './author/enrollment.mjs';

const dist = fileURLToPath(new URL('../dist/',import.meta.url));
const mime = {'.html':'text/html; charset=utf-8','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.png':'image/png','.woff2':'font/woff2','.ico':'image/x-icon'};
const roles = ['ui','reporter','runtime'];
const hash = value => createHash('sha256').update(value).digest();
const defaults = join(homedir(),'Library','Application Support','Automation Hub Next');

async function privateToken(directory,role) {
  const path = join(directory,`${role}.token`);
  try { await writeFile(path,randomBytes(32).toString('hex'),{flag:'wx',mode:0o600}); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const file = await open(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await file.stat();
    if (!st.isFile() || st.uid !== process.getuid() || (st.mode & 0o7777)!==0o600 || st.size>128)
      throw new Error(`Unsafe permissions on ${role} token.`);
    const token = (await file.readFile('utf8')).trim();
    if (!/^[a-f0-9]{64}$/.test(token)) throw new Error(`Invalid ${role} token.`);
    return token;
  } finally {await file.close();}
}

async function readBody(request) {
  if (!['POST','PUT','PATCH','DELETE'].includes(request.method)) return {};
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 4*1024*1024) reject(413,'Request too large.');
    chunks.push(chunk);
  }
  if (!size) return {};
  if (request.headers['content-type']?.split(';')[0] !== 'application/json')
    reject(415,'Send JSON.');
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString()); } catch { reject(400,'Invalid JSON.'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) reject(400,'Expected a JSON object.');
  return value;
}

export async function startHub({directory=process.env.HUB_DATA_DIR || defaults,
  port=Number(process.env.HUB_PORT ?? 4321),modules,providerTokenDirectory=conventionalAuthorDirectory()}={}) {
  if (!isAbsolute(directory)) throw new Error('HUB_DATA_DIR must be absolute.');
  if (!modules) {
    const [n8n,author,workers]=await Promise.all([import('./n8n/service.mjs'),import('./author/service.mjs'),import('./workers/service.mjs')]);
    modules = {
      n8n,author,workers,
      connect:{connectRoute:async args=>(await import('./connect/service.mjs')).connectRoute(args)},
      knowledge:{knowledgeRoute},
    };
  }
  await mkdir(directory,{recursive:true,mode:0o700});
  const st = await lstat(directory);
  if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o077))
    throw new Error('Hub state requires an owner-only directory (mode 0700).');
  // OS releases this lease even after SIGKILL. Two service instances may not
  // open the same directory, including when each requested an ephemeral port.
  const lease = new DatabaseSync(join(directory,'service-lock.sqlite'));
  let server,ledger,origin;
  const stops = [];
  try {
    lease.exec('BEGIN EXCLUSIVE');
    const tokens = Object.fromEntries(await Promise.all(roles.map(async r=>[r,await privateToken(directory,r)])));
    const providerRegistry = async () => {
      const providers = modules.author?.authorRoute ? await enrolledProviders(directory) : new Map();
      const values = [...Object.values(tokens), ...[...providers.values()].map(provider=>provider.token)];
      if (new Set(values).size!==values.length) throw new Error('Hub roles must have distinct private tokens.');
      return providers;
    };
    await providerRegistry();
    let providerRevocation = 0;
    ledger = openLedger(directory);
    let workerRecovery='ready';
    if (modules.workers?.startWorkers) {
      let running;
      const drain=()=>{
        if (!running) running=Promise.resolve().then(()=>modules.workers.startWorkers({
          directory,emit:event=>ledger.emit('workers',event),
        })).then(()=>{workerRecovery='ready';},()=>{workerRecovery='unavailable';}).finally(()=>{running=null;});
        return running;
      };
      await drain();
      const timer=setInterval(drain,15000);
      timer.unref();
      stops.push(async()=>{clearInterval(timer);await running;await modules.workers.stopWorkers?.({directory});});
    }
    const isReservedCredential = async token => Object.values(tokens).includes(token) ||
      [...(await providerRegistry()).values()].some(provider=>provider.token===token);
    const reporting = await managedReporting(directory, async token => [
      process.env.HUB_N8N_API_KEY, process.env.HUB_AUTHOR_N8N_API_KEY, process.env.HUB_N8N_MCP_TOKEN,
    ].includes(token) || await isReservedCredential(token));
    const routes = {reporting:reporting.route,n8n:modules.n8n?.n8nRoute,connect:modules.connect?.connectRoute,
      // Both operator workspaces offer the same read-only recording, independent of live providers.
      sample:async args=>(await import('./sample/service.mjs')).sampleRoute(args),
      author:modules.author?.authorRoute,workers:modules.workers?.workerRoute,
      knowledge:modules.knowledge?.knowledgeRoute,
      deployment:modules.deployment?.deploymentRoute ?? localDeploymentRoute};
    const preconnections = new Set();
    let draining = false;
    let activeWrites = 0;
    server = createServer(async (req,res)=>{
      preconnections.delete(req.socket);
      let tracked = false;
      res.setHeader('Cache-Control','no-store');
      res.setHeader('Referrer-Policy','no-referrer');
      res.setHeader('X-Content-Type-Options','nosniff');
      res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'");
      const sendHeaders = (status,headers) => res.writeHead(status,draining ? {...headers,Connection:'close'} : headers);
      const json = (status,value)=>{sendHeaders(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value));};
      try {
        const dockerWorker = origin && !req.headers.origin &&
          req.headers.host === `host.docker.internal:${new URL(origin).port}` && req.url?.startsWith('/api/workers/');
        if (!origin || (req.headers.host !== new URL(origin).host && !dockerWorker) ||
            (req.headers.origin && req.headers.origin !== origin)) reject(403,'Invalid local origin.');
        const url = new URL(req.url,origin);
        if (url.origin !== origin) reject(403,'Invalid local origin.');
        const path = url.pathname;
        const method = req.method;
        if (!path.startsWith('/api/')) {
          if (method !== 'GET' && method !== 'HEAD') reject(405,'Method not allowed.');
          const file = resolve(dist,'.'+(path==='/'?'/index.html':decodeURIComponent(path)));
          if (!file.startsWith(resolve(dist)+sep) || !mime[extname(file)]) reject(404,'File not found.');
          let bytes;
          try { bytes = await readFile(file); } catch { reject(404,'Build the interface with npm run build.'); }
          sendHeaders(200,{'Content-Type':mime[extname(file)]});res.end(method==='HEAD'?undefined:bytes);return;
        }
        const challenge = url.searchParams.get('challenge');
        if (method==='GET' && path==='/api/identity' && /^[a-f0-9]{64}$/.test(challenge || '')) {
          const role = url.searchParams.get('role') || 'ui';
          const token = roles.includes(role) ? tokens[role] : role.startsWith(providerRolePrefix)
            ? (await providerRegistry()).get(role)?.token : null;
          if (!token) reject(400,'Unknown role.');
          return json(200,{proof:createHmac('sha256',token).update(`hub-v1:${origin}:${challenge}`).digest('hex')});
        }
        const provided = hash(req.headers.authorization || '');
        let role = roles.find(r=>timingSafeEqual(provided,hash(`Bearer ${tokens[r]}`)));
        let authorToken;
        if (!role && /^Bearer [a-f0-9]{64}$/.test(req.headers.authorization ?? '')) {
          for (const [candidate, member] of await providerRegistry()) {
            if (timingSafeEqual(provided,hash(`Bearer ${member.token}`))) {
              role = candidate;
              authorToken = member.token;
            }
          }
        }
        if (!role) reject(401,'Reopen Automation Hub to start a private session.');
        if (dockerWorker && role!=='runtime') reject(403,'A Docker worker needs its runtime token.');
        if (role==='runtime' && !path.startsWith('/api/workers/')) reject(403,'Worker endpoint required.');
        if (role==='reporter' && (method!=='GET' || !['/api/events','/api/summary'].includes(path)))
          reject(403,'The reporting token grants read-only feed access.');
        const provider = authorToken ? async () => {
          const latest = (await providerRegistry()).get(role);
          if (!latest || !timingSafeEqual(hash(latest.token), hash(authorToken))) reject(401,'Author provider enrollment changed.');
          return {id:latest.id,workflows:latest.workflows,bindings:latest.bindings,enrollmentId:latest.enrollmentId};
        } : undefined;
        if (provider && path!=='/api/author' && !path.startsWith('/api/author/'))
          reject(403,'Author provider endpoint required.');
        if (method==='GET' && path==='/api/health') return json(200,{status:'online',version:'1',workerRecovery,
          ...(url.searchParams.get('view')==='upgrade' && {activeWrites})});
        // Continue counting even if the client disconnects before its native
        // operation has finished. No private request information is returned.
        if (method!=='GET' && method!=='HEAD') { activeWrites++; tracked=true; }
        const source = path.split('/')[2];
        const args = {method,path,role,provider,directory,workerRecovery,query:url.searchParams,body:await readBody(req),
          emit:event=>ledger.emit(source,event)};
        if (path === '/api/attention' && method === 'GET' && role === 'ui') {
          const [workers, studio] = await Promise.allSettled([
            routes.workers?.({ ...args, path:'/api/workers/needs-you', query:new URLSearchParams('limit=100') }),
            modules.author?.studioActivity?.(directory),
          ]);
          return json(200, { items:workers.value?.items ?? [], nextCursor:workers.value?.nextCursor ?? null,
            workerError:workers.status === 'rejected', studioError:studio.status === 'rejected',
            requests:studio.value?.requests ?? [], truncated:studio.value?.truncated ?? false });
        }
        const enrollment = path==='/api/connect/author-providers';
        const result = enrollment
          ? (providerTokenDirectory && modules.author?.authorRoute ? await authorEnrollmentRoute({ ...args,
            tokenDirectory:providerTokenDirectory,origin }) : undefined)
          : ledger.route(args) ?? (Object.hasOwn(routes,source) ? await routes[source]?.(
              source==='connect' ? {...args,isReservedCredential} : args) : undefined);
        if (result===undefined) reject(404,'Unknown operation.');
        if (enrollment && method==='DELETE' && result.revoked) providerRevocation++;
        // Recheck before sending private results, including a revocation that completed during the registry read.
        if (provider) {
          let observedRevocation;
          do {
            observedRevocation = providerRevocation;
            await provider();
          } while (observedRevocation !== providerRevocation);
        }
        json(200,result);
      } catch (error) {
        const status = error.status ?? error.statusCode;
        const publicError = Number.isInteger(status) && status>=400 && status<=599;
        const startRate = status===429 && error.code==='WORKER_START_RATE';
        if (startRate) res.setHeader('Retry-After',String(error.retryAfterSeconds));
        json(publicError?status:500,{error:publicError?error.message:'The local operation could not finish.',
          ...(publicError && typeof error.code==='string' ? {code:error.code} : {}),
          ...(startRate ? {retryAt:error.retryAt,retryAfterSeconds:error.retryAfterSeconds} : {})});
      } finally { if (tracked) activeWrites--; }
    });
    server.on('connection', socket=>{
      if (draining) {
        socket.destroy();
        return;
      }
      preconnections.add(socket);
      socket.once('close',()=>preconnections.delete(socket));
    });
    await new Promise((ok,fail)=>server.once('error',fail).listen(port,'127.0.0.1',ok));
    origin = `http://127.0.0.1:${server.address().port}`;
    if (modules.n8n?.startObserver)
      stops.push(await modules.n8n.startObserver({directory,emit:e=>ledger.emit('n8n',e)}));
    if (modules.author?.startAuthor)
      stops.push(await modules.author.startAuthor({directory,emit:e=>ledger.emit('author',e)}));
    await writeFile(join(directory,'endpoint.tmp'),JSON.stringify({origin}),{mode:0o600});
    await rename(join(directory,'endpoint.tmp'),join(directory,'endpoint.json'));
    reporting.start();
    return {origin,close:async()=>{
      await reporting.close();
      await rm(join(directory,'endpoint.json'),{force:true});
      await new Promise(ok=>{
        draining = true;
        server.close(ok);
        // WebKit can preconnect without making a request. Node does not
        // reliably consider those sockets idle when closing an HTTP server.
        for (const socket of preconnections) socket.destroy();
      });
      for (const stop of stops) await stop?.();
      ledger.close();lease.close();
    }};
  } catch (error) {
    server?.close();
    for (const stop of stops) await stop?.();
    ledger?.close();lease.close();throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.umask(0o077);
  const hub = await startHub();
  console.log(`Automation Hub listening at ${hub.origin}`);
  let closing = false;
  for (const signal of ['SIGINT','SIGTERM']) process.on(signal,async()=>{
    if (closing) return; closing=true;await hub.close();process.exit(0);
  });
}
