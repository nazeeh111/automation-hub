const validId = value => typeof value==='string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const validGroup = value => typeof value==='string' && value.trim().length>0 &&
  value.length<=256 && !/[\u0000-\u001f\u007f]/.test(value);
const invalid = () => {throw Object.assign(new Error('Invalid workspace preference.'),{status:400});};

export function preferences(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS favorites (
      kind TEXT NOT NULL, instanceId TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(kind,instanceId,id));
    CREATE TABLE IF NOT EXISTS folded_groups (name TEXT PRIMARY KEY);`);
  const setting = db.prepare('SELECT value FROM metadata WHERE name=?');
  const saveSetting = db.prepare('INSERT INTO metadata(name,value) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value');
  function read() {
    return {theme:setting.get('theme')?.value ?? 'system',
      sidebarCollapsed:setting.get('sidebar-collapsed')?.value==='1',
      favorites:db.prepare('SELECT kind,instanceId,id FROM favorites ORDER BY kind,instanceId,id').all(),
      collapsedGroups:db.prepare('SELECT name FROM folded_groups ORDER BY name').all().map(row=>row.name)};
  }
  return function preferenceRoute({method,body}) {
    if(method==='GET') return read();
    if(method!=='PUT') throw Object.assign(new Error('Use GET or PUT for preferences.'),{status:405});
    if(!body || !Object.keys(body).length || !Object.keys(body).every(key=>
      ['theme','sidebarCollapsed','favorite','group'].includes(key))) invalid();
    const {theme,sidebarCollapsed,favorite,group}=body;
    if ('theme' in body && !['system','light','dark'].includes(theme)) invalid();
    if ('sidebarCollapsed' in body && typeof sidebarCollapsed!=='boolean') invalid();
    if ('favorite' in body && (!favorite || favorite.kind!=='workflow' ||
      !validId(favorite.instanceId) || !validId(favorite.id) || typeof favorite.enabled!=='boolean')) invalid();
    if ('group' in body && (!group || !validGroup(group.name) || typeof group.collapsed!=='boolean')) invalid();
    // Patch individual rows rather than writing a browser's potentially stale copy
    // of the whole sidebar. Two windows can favorite different records safely.
    db.exec('BEGIN IMMEDIATE');
    try {
      if (theme) saveSetting.run('theme',theme);
      if (sidebarCollapsed!==undefined) saveSetting.run('sidebar-collapsed',sidebarCollapsed?'1':'0');
      if (favorite) {
        const sql=favorite.enabled?'INSERT OR IGNORE INTO favorites VALUES(?,?,?)':
          'DELETE FROM favorites WHERE kind=? AND instanceId=? AND id=?';
        db.prepare(sql).run(favorite.kind,favorite.instanceId,favorite.id);
      }
      if (group) {
        const sql=group.collapsed?'INSERT OR IGNORE INTO folded_groups VALUES(?)':'DELETE FROM folded_groups WHERE name=?';
        db.prepare(sql).run(group.name);
      }
      db.exec('COMMIT');
    } catch(error) {db.exec('ROLLBACK');throw error;}
    return read();
  };
}
