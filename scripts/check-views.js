'use strict';

// Render every view against mock locals to catch template errors before runtime.
const ejs = require('ejs');
const fs  = require('fs');
const path = require('path');

const viewsDir = path.join(__dirname, '..', 'views');

const mockUser = {
  id: 1,
  username: 'yogesh',
  display_name: 'Yogesh Rathia',
  hpc_username: 'yogesh.rathia',
  ssh_host: 'mock-hpc',
  ssh_port: 22,
  home_dir: '/home/yogesh.rathia',
  venv_path: '/home/yogesh.rathia/envs/gnn-research',
  default_queue: 'gpu',
  default_walltime: '04:00:00',
  default_gpus: 1,
  is_admin: 1,
};

const baseLocals = {
  title: 'Test',
  user: mockUser,
  unread: 2,
  active: 'dashboard',
  body: '<p>mock body</p>',
};

const files = fs.readdirSync(viewsDir)
  .filter(f => f.endsWith('.ejs'))
  .concat(fs.readdirSync(path.join(viewsDir, 'partials')).map(f => `partials/${f}`));

let pass = 0, fail = 0;
for (const rel of files) {
  const full = path.join(viewsDir, rel);
  try {
    ejs.render(fs.readFileSync(full, 'utf8'), baseLocals, { filename: full, root: viewsDir });
    console.log(`OK    ${rel}`);
    pass++;
  } catch (e) {
    console.log(`FAIL  ${rel}: ${e.message.split('\n')[0]}`);
    fail++;
  }
}

// Layout needs a body variable; test with and without a local profile.
try {
  const anonLocals = { ...baseLocals, user: null, body: '<p>local page</p>' };
  ejs.render(fs.readFileSync(path.join(viewsDir, 'layout.ejs'), 'utf8'), anonLocals,
    { filename: path.join(viewsDir, 'layout.ejs'), root: viewsDir });
  console.log('OK    layout.ejs (anon)');
} catch (e) {
  console.log(`FAIL  layout.ejs (anon): ${e.message.split('\n')[0]}`);
  fail++;
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
