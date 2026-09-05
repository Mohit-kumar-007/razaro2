/**
 * logger.js — Diagnostic logger for Razorpay Webhook Toolkit
 *
 * Uses chalk v4 (CommonJS) for colored terminal output.
 * Each log level maps to a specific color + prefix so developers
 * can instantly see what the webhook receiver is doing.
 */

'use strict';

const chalk = require('chalk');

/** ISO timestamp for log lines */
const ts = () => new Date().toISOString();

const logger = {
  /**
   * General info messages (blue)
   * @param {string} msg
   * @param {object} [meta]
   */
  info(msg, meta) {
    console.log(chalk.blue(`[${ts()}] [INFO]  ${msg}`), meta ? JSON.stringify(meta, null, 2) : '');
  },

  /**
   * Successful operations (green)
   * @param {string} msg
   * @param {object} [meta]
   */
  success(msg, meta) {
    console.log(chalk.green(`[${ts()}] [OK]    ${msg}`), meta ? JSON.stringify(meta, null, 2) : '');
  },

  /**
   * Warnings — non-fatal but worth investigating (yellow)
   * @param {string} msg
   * @param {object} [meta]
   */
  warn(msg, meta) {
    console.log(chalk.yellow(`[${ts()}] [WARN]  ${msg}`), meta ? JSON.stringify(meta, null, 2) : '');
  },

  /**
   * Hard errors — signature failure, DB error, etc. (red)
   * @param {string} msg
   * @param {object} [meta]
   */
  error(msg, meta) {
    console.error(chalk.red(`[${ts()}] [ERROR] ${msg}`), meta ? JSON.stringify(meta, null, 2) : '');
  },

  /**
   * Duplicate event detected — event already processed (magenta)
   * @param {string} msg
   * @param {object} [meta]
   */
  dup(msg, meta) {
    console.log(chalk.magenta(`[${ts()}] [DUP]   ${msg}`), meta ? JSON.stringify(meta, null, 2) : '');
  },

  /**
   * Background processor messages (cyan)
   * @param {string} msg
   * @param {object} [meta]
   */
  proc(msg, meta) {
    console.log(chalk.cyan(`[${ts()}] [PROC]  ${msg}`), meta ? JSON.stringify(meta, null, 2) : '');
  },

  /**
   * Diagnostic messages that help developers understand WHAT went wrong (bold yellow)
   * This is the core DX improvement — not just "bad signature" but WHY.
   * @param {string} msg
   */
  diagnostic(msg) {
    console.log(chalk.bold.yellow(`[${ts()}] [DIAG]  ⚠  ${msg}`));
  },
};

module.exports = logger;
