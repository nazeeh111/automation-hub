import { workerFailure } from '../network.mjs';
import { retainDownload, uploadFile } from './files.mjs';
import { getAuthenticated, sendUpload } from './network.mjs';
import { browserAnswer, contentType, fileLimit } from './policy.mjs';
import { beginSession, matchingAccount } from './session.mjs';

export const takeoverIdentity = item => JSON.stringify([item.run_id, item.id, item.revision, item.attempt, item.requestId]);

export function browserSessionCheckpoint(options, attempt) {
  const { origin, account, operation, approval } = options;
  const action = `${operation.type} ${operation.filename}`;
  const standing = approval === 'standing';
  return {
    kind: 'browser',
    prompt: standing ? `Open the local browser to sign in and resume the pre-approved ${action}.`
      : `Open the local browser to sign in, then authorize ${action} for this item.`,
    expectedAnswer: browserAnswer,
    browserSession: { origin, account, action, standing },
    screen: { title: `${operation.type === 'upload' ? 'Upload' : 'Download'} ${operation.filename}`,
      text: operation.sha256 ? `Approved file SHA-256: ${operation.sha256}` : 'Save to the private account outbox.' },
    atAttempt: attempt,
  };
}

async function receipt(browser, options, key, signal) {
  const path = `${options.operation.receipt}?operation=${encodeURIComponent(key)}`;
  const payload = await getAuthenticated(browser.context, options, path, {
    signal, mediaType: 'application/json', limit: 4096,
  });
  try {
    const value = JSON.parse(payload);
    if (value.operation !== key || value.account !== options.account || value.sha256 !== options.operation.sha256
        || typeof value.receiptId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(value.receiptId)) throw new Error();
    return { receiptId: value.receiptId, operation: key, account: value.account,
      sha256: value.sha256, filename: options.operation.filename };
  } catch { throw workerFailure('BROWSER_SESSION_RECEIPT', 'The site has not supplied a matching receipt.'); }
}

async function authenticated(browser, options) {
  await browser.page.goto(options.origin + options.ready);
  return matchingAccount(browser.page, options);
}

export async function browserSessionStep(item, context, options) {
  const question = () => ({ question: browserSessionCheckpoint(options, item.attempt), clearAnswer: true });
  if (options.approval !== 'standing'
      && (item.answer !== browserAnswer || item.checkpoint?.atAttempt !== item.attempt - 1)) return question();
  const { signal, browserDirectory, operationKey } = context;
  const { operation, origin } = options;
  const mode = operation.type === 'upload' ? 'upload' : 'read';
  const retained = await beginSession(browserDirectory, options, context.claim, mode, signal);
  try {
    const browser = await retained.browser;
    if (!await authenticated(browser, options)) return question();
    if (operation.type === 'download') {
      const buffer = await getAuthenticated(browser.context, options, operation.path, {
        signal, mediaType: contentType(operation.filename), limit: fileLimit,
      });
      signal.throwIfAborted();
      return { result: await retainDownload(retained.paths, operation, operationKey, buffer) };
    }
    const file = await uploadFile(retained.paths, operation);
    const { page } = browser;
    await page.goto(origin + operation.page);
    if (!await matchingAccount(page, options, operation.page)) return question();
    const submit = page.locator(`#${operation.submitElement}`);
    const form = await submit.evaluate((element, { fileElement, keyElement, hiddenElements = [] }) => {
      const form = element.form;
      const file = document.getElementById(fileElement);
      const key = document.getElementById(keyElement);
      const hidden = hiddenElements.map(id => document.getElementById(id));
      if (!form || file?.form !== form || file.type !== 'file' || key?.form !== form || key.type !== 'hidden'
          || hidden.some(input => input?.form !== form || input.type !== 'hidden')) return null;
      return {
        action: element.hasAttribute('formaction') ? element.formAction : form.action,
        method: element.hasAttribute('formmethod') ? element.formMethod : form.method,
        encoding: element.hasAttribute('formenctype') ? element.formEnctype : form.enctype,
        file: file.name, key: key.name, hidden: hidden.map(({ name, value }) => ({ name, value })),
      };
    }, operation);
    if (form?.action !== origin + operation.post || form.method !== 'post' || form.encoding !== 'multipart/form-data') {
      throw workerFailure('BROWSER_SESSION_FORM', 'The live form does not match the approved upload.');
    }
    const names = [form.file, form.key, ...form.hidden.map(field => field.name)];
    if (new Set(names).size !== names.length || !names.every(name => /^[a-zA-Z0-9_.-]{1,80}$/.test(name))
        || form.hidden.some(({ value }) => value.length > 2048)) {
      throw workerFailure('BROWSER_SESSION_FORM', 'The live form fields do not match the approved upload.');
    }
    await page.locator(`#${operation.fileElement}`).setInputFiles(file);
    await page.locator(`#${operation.keyElement}`).evaluate((element, key) => { element.value = key; }, operationKey);
    await submit.click({ trial: true });
    if (!await matchingAccount(page, options, operation.page)) return question();
    // Browser navigation can replay a POST on connection loss. The approved
    // form is sent once through a disposable, non-retrying HTTP connection.
    await sendUpload(browser.context, options, form, file, operationKey, context);
    return { result: context.commitReceipt(await receipt(browser, options, operationKey, signal)) };
  } catch (error) {
    if (error.code?.startsWith('BROWSER_')) throw error;
    throw workerFailure('BROWSER_SESSION_STEP', 'The configured site operation did not finish or could not be confirmed.', true);
  } finally { await retained.close(); }
}

export async function reconcileBrowserReceipt(options, directory, key, signal) {
  let retained;
  try {
    retained = await beginSession(directory, options, key, 'read', signal);
    const browser = await retained.browser;
    if (!await authenticated(browser, options)) return null;
    return await receipt(browser, options, key, signal);
  } catch { return null; }
  finally { await retained?.close(); }
}
