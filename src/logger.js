// small colored logger, one color per level so it's easy to scan the terminal
'use strict';

const chalk = require('chalk');

const ts = () => new Date().toISOString();

const logger = {
  info(msg, meta) {
    console.log(chalk.blue(`[${ts()}] [INFO]  ${msg}`), meta ? JSON.stringify(meta, null, 2) : '');
  },

  success(msg, meta) {
    console.log(chalk.green(`[${ts()}] [OK]    ${msg}`), meta ? JSON.stringify(meta, null, 2) : '');
  },

  warn(msg, meta) {
    console.log(chalk.yellow(`[${ts()}] [WARN]  ${msg}`), meta ? JSON.stringify(meta, null, 2) : '');
  },

  error(msg, meta) {
    console.error(chalk.red(`[${ts()}] [ERROR] ${msg}`), meta ? JSON.stringify(meta, null, 2) : '');
  },

  dup(msg, meta) {
    console.log(chalk.magenta(`[${ts()}] [DUP]   ${msg}`), meta ? JSON.stringify(meta, null, 2) : '');
  },

  proc(msg, meta) {
    console.log(chalk.cyan(`[${ts()}] [PROC]  ${msg}`), meta ? JSON.stringify(meta, null, 2) : '');
  },

  // the diagnostic messages are the actual point of this project - not just
  // "bad signature" but why
  diagnostic(msg) {
    console.log(chalk.bold.yellow(`[${ts()}] [DIAG]  ⚠  ${msg}`));
  },
};

module.exports = logger;
