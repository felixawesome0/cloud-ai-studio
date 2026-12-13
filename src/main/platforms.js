'use strict';
// Target platforms for the tool crew. The crew used to plan every project as Node.js or Python, so a
// "WordPress plugin" came out as package.json + index.js. Each platform here says:
//   - stack:    what the architect must plan with (language, structure, conventions)
//   - rules:    what the coder must follow (security and the platform's coding standards)
//   - required: files that must exist (checked after the coder; missing ones are asked for again)
//   - verify:   static checks run on the result (plus `php -l` when PHP is installed); problems go back to the coder
//   - pack:     how the zip is laid out (WordPress installs a zip with one top folder = the plugin slug)
//   - agentTests: whether the generic tester agent (npm / pytest) makes sense for it

const fs = require('fs');
const path = require('path');

const slugify = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

/** Words that describe the request, not the product ("build me a wordpress voting plugins and compile as zip" → "voting"). */
const FILLER = /\b(please|pls|can you|could you|i need|i want|build|create|make|write|develop|design|code|generate|me|my|us|a|an|the|new|simple|basic|full|complete|working|wordpress|wp|woocommerce|plugins?|themes?|extensions?|chrome|browser|and|then|also|compile[sd]?|package[sd]?|bundle[sd]?|zip(ped)?|as|into|in|to|it|for|with|file|one|that|which|of)\b/gi;

/** A short product slug for the folder / plugin name: "voting-plugin", "event-booking-theme". */
function productSlug(goal, suffix = '') {
  const core = slugify(String(goal || '').replace(/\.zip\b/gi, ' ').replace(FILLER, ' ')).split('-').filter(Boolean).slice(0, 3).join('-');
  const base = core || 'my';
  return suffix && !base.endsWith(suffix) ? `${base}-${suffix}` : base;
}

const listFiles = (root, filter = () => true) => {
  const out = [];
  const walk = (d, depth) => {
    if (depth > 8) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (['node_modules', '.git', 'vendor', 'design', 'docs'].includes(e.name) && depth === 0) continue;
      if (['node_modules', '.git', 'vendor'].includes(e.name)) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (filter(p)) out.push(p);
    }
  };
  if (fs.existsSync(root)) walk(root, 0);
  return out;
};
const rel = (root, p) => path.relative(root, p).split(path.sep).join('/');

// ------------------------------------------------------------------ WordPress
const WP_RULES = `WordPress coding rules (follow all of them):
- PHP 7.4+ compatible. No Composer or npm needed to run: WordPress loads the plugin as-is.
- Main file <slug>.php with the plugin header comment: Plugin Name, Description, Version, Author, License: GPL-2.0-or-later, Text Domain: <slug>, Requires at least, Requires PHP.
- EVERY PHP file starts with: <?php then  if ( ! defined( 'ABSPATH' ) ) { exit; }   (uninstall.php checks WP_UNINSTALL_PLUGIN instead).
- Prefix every function, class, option, hook, shortcode and table with a unique prefix (e.g. vp_ / VP_), or use a namespace.
- Hooks: register_activation_hook / register_deactivation_hook in the main file; create tables with dbDelta() on activation; uninstall.php removes options and tables.
- Security: check capabilities (current_user_can) for admin actions; nonces for every form and AJAX call (wp_nonce_field + check_admin_referer, or check_ajax_referer); sanitize every input (sanitize_text_field, absint, sanitize_email, wp_unslash first); escape every output (esc_html, esc_attr, esc_url, wp_kses_post); database queries with variables ONLY through $wpdb->prepare().
- Front end: wp_enqueue_script / wp_enqueue_style (files in assets/), wp_localize_script for the AJAX URL and nonce; AJAX through admin-ajax.php (wp_ajax_ / wp_ajax_nopriv_) or the REST API (register_rest_route with a permission_callback).
- Settings page with the Settings API (register_setting, add_settings_field) under add_menu_page / add_options_page.
- Translatable strings with __() / esc_html__() and the text domain. Include readme.txt in the WordPress.org format (=== Name ===, Stable tag, == Description ==, == Installation ==, == Changelog ==).
- No external services unless asked; for payments use the provider's official test mode and never store card numbers.`;

function wpChecks(root) {
  const issues = [];
  const php = listFiles(root, (p) => /\.php$/i.test(p));
  if (!php.length) return [{ file: '(project)', problem: 'There is no PHP file: a WordPress plugin needs a main <slug>.php file with the plugin header.' }];
  const mainFiles = php.filter((p) => path.dirname(p) === root && /Plugin Name\s*:/i.test(fs.readFileSync(p, 'utf8').slice(0, 4000)));
  if (!mainFiles.length) issues.push({ file: '(project)', problem: 'No main plugin file: a PHP file in the plugin folder must start with the header comment containing "Plugin Name:".' });
  for (const p of php) {
    const src = fs.readFileSync(p, 'utf8');
    const f = rel(root, p);
    if (!/^\s*<\?php/.test(src)) issues.push({ file: f, problem: 'Does not start with <?php.' });
    const isUninstall = /(^|\/)uninstall\.php$/i.test(f);
    if (isUninstall && !/WP_UNINSTALL_PLUGIN/.test(src)) issues.push({ file: f, problem: "uninstall.php must start with: if ( ! defined( 'WP_UNINSTALL_PLUGIN' ) ) { exit; }" });
    if (!isUninstall && !/defined\s*\(\s*['"]ABSPATH['"]\s*\)/.test(src)) issues.push({ file: f, problem: "Missing the direct-access guard after <?php: if ( ! defined( 'ABSPATH' ) ) { exit; }" });
    const usesInput = /\$_(POST|GET|REQUEST)\s*\[/.test(src);
    if (usesInput && !/wp_verify_nonce|check_admin_referer|check_ajax_referer/.test(src)) issues.push({ file: f, problem: 'Reads $_POST / $_GET without checking a nonce (use check_admin_referer, check_ajax_referer or wp_verify_nonce).' });
    if (usesInput && !/sanitize_\w+\s*\(|absint\s*\(|intval\s*\(|wp_kses|filter_input|\(int\)|\(float\)|is_numeric/.test(src)) issues.push({ file: f, problem: 'Uses request input without sanitizing it (sanitize_text_field, absint, sanitize_email…).' });
    if (/\$wpdb->(query|get_results|get_var|get_row|get_col)\s*\(\s*["'][^"']*\$\w+/.test(src) || /\$wpdb->(query|get_results|get_var|get_row|get_col)\s*\(\s*"[^"]*\{\$/.test(src)) issues.push({ file: f, problem: 'A database query puts a variable straight into SQL: use $wpdb->prepare().' });
    if (/echo\s+\$_(POST|GET|REQUEST)/.test(src)) issues.push({ file: f, problem: 'Echoes request input directly: escape it (esc_html / esc_attr).' });
    if (/\brequire(_once)?\s*\(?\s*['"][^'"]*vendor\/autoload\.php/.test(src) && !fs.existsSync(path.join(root, 'vendor', 'autoload.php'))) issues.push({ file: f, problem: 'Requires vendor/autoload.php, which does not exist: the plugin must work without running Composer.' });
    // files it includes must exist
    for (const m of src.matchAll(/(?:require|include)(?:_once)?\s*\(?\s*(?:plugin_dir_path\s*\(\s*__FILE__\s*\)|__DIR__|dirname\s*\(\s*__FILE__\s*\))\s*\.\s*['"]\/?([^'"]+\.php)['"]/g)) {
      const target = path.join(path.dirname(p), m[1]);
      if (!fs.existsSync(target)) issues.push({ file: f, problem: `Includes ${m[1]}, which was not written.` });
    }
  }
  if (!fs.existsSync(path.join(root, 'readme.txt'))) issues.push({ file: 'readme.txt', problem: 'Missing readme.txt (WordPress.org format: === Name ===, Stable tag, == Description ==, == Installation ==).' });
  return issues;
}

const PLATFORMS = [
  {
    id: 'woocommerce',
    test: /\bwoo\s?commerce\b/i,
    label: 'WooCommerce extension (WordPress plugin, PHP)',
    suffix: 'woocommerce',
    stack: 'A WordPress plugin in PHP that extends WooCommerce (check class_exists( "WooCommerce" ) and show an admin notice if it is missing). Use WooCommerce hooks and APIs (e.g. WC_Payment_Gateway for payment methods, woocommerce_* actions and filters). No Node.js or Python.',
    rules: WP_RULES,
    required: (slug) => [`${slug}.php`, 'readme.txt', 'uninstall.php'],
    verify: wpChecks,
    php: true,
    pack: 'wordpress',
    agentTests: false,
  },
  {
    id: 'wp-theme',
    test: /\b(wordpress|wp)\b[^.\n]{0,40}\btheme\b|\btheme\b[^.\n]{0,30}\b(wordpress|wp)\b/i,
    label: 'WordPress theme (PHP)',
    suffix: 'theme',
    stack: 'A WordPress theme: style.css with the theme header, functions.php, index.php, header.php, footer.php, single.php, page.php, template-parts/, assets/. Use the template hierarchy, wp_head()/wp_footer(), the customizer for options. No Node.js or Python build needed.',
    rules: WP_RULES.replace('Main file <slug>.php with the plugin header comment: Plugin Name, Description, Version, Author, License: GPL-2.0-or-later, Text Domain: <slug>, Requires at least, Requires PHP.', 'style.css starts with the theme header: Theme Name, Description, Version, Author, License, Text Domain, Requires at least, Requires PHP.').replace(/EVERY PHP file starts with[^\n]*\n/, 'Template files output HTML; functions.php and inc/*.php start with the ABSPATH guard.\n'),
    required: () => ['style.css', 'functions.php', 'index.php', 'readme.txt'],
    verify: (root) => {
      const issues = [];
      const css = path.join(root, 'style.css');
      if (!fs.existsSync(css) || !/Theme Name\s*:/i.test(fs.readFileSync(css, 'utf8').slice(0, 3000))) issues.push({ file: 'style.css', problem: 'style.css must start with the theme header comment containing "Theme Name:".' });
      for (const p of listFiles(root, (x) => /\.php$/i.test(x))) if (!/<\?php/.test(fs.readFileSync(p, 'utf8'))) issues.push({ file: rel(root, p), problem: 'No <?php in this PHP file.' });
      return issues;
    },
    php: true,
    pack: 'wordpress',
    agentTests: false,
  },
  {
    id: 'wp-plugin',
    test: /\b(wordpress|wp)\b|\bshortcode\b|\bgutenberg\b/i,
    label: 'WordPress plugin (PHP)',
    suffix: 'plugin',
    stack: 'A WordPress plugin in PHP (no Node.js or Python, no build step): main <slug>.php, includes/ (classes), admin/ (settings page), public/ (front end, shortcodes, blocks), assets/css and assets/js, languages/, uninstall.php, readme.txt.',
    rules: WP_RULES,
    required: (slug) => [`${slug}.php`, 'readme.txt', 'uninstall.php'],
    verify: wpChecks,
    php: true,
    pack: 'wordpress',
    agentTests: false,
  },
  {
    id: 'chrome-extension',
    test: /\b(chrome|browser|edge|firefox)\s+(extension|add-?on|plugin)\b/i,
    label: 'Browser extension (Manifest V3)',
    suffix: 'extension',
    stack: 'A browser extension with Manifest V3: manifest.json (manifest_version 3), a service worker (background.js), content scripts, popup.html/js/css, options page if needed, icons/. Plain JavaScript, no build step.',
    rules: 'Manifest V3 only (no background pages, no remote code, no eval). Ask for the fewest permissions needed. Use chrome.storage for settings. Content Security Policy compliant (no inline scripts in HTML).',
    required: () => ['manifest.json'],
    verify: (root) => {
      const issues = [];
      const mf = path.join(root, 'manifest.json');
      if (!fs.existsSync(mf)) return [{ file: 'manifest.json', problem: 'Missing manifest.json.' }];
      let m = null;
      try {
        m = JSON.parse(fs.readFileSync(mf, 'utf8'));
      } catch (e) {
        return [{ file: 'manifest.json', problem: `Not valid JSON: ${e.message}` }];
      }
      if (m.manifest_version !== 3) issues.push({ file: 'manifest.json', problem: 'manifest_version must be 3.' });
      const refs = [m.background && m.background.service_worker, m.action && m.action.default_popup, m.options_page, ...((m.content_scripts || []).flatMap((c) => [...(c.js || []), ...(c.css || [])]))].filter(Boolean);
      for (const r of refs) if (!fs.existsSync(path.join(root, r))) issues.push({ file: 'manifest.json', problem: `Refers to ${r}, which was not written.` });
      return issues;
    },
    pack: 'folder',
    agentTests: false,
  },
];

/** The platform a request is for, or null (the architect then picks a stack). */
function detectPlatform(text) {
  const t = String(text || '');
  return PLATFORMS.find((p) => p.test.test(t)) || null;
}

/** The platform of existing code (an uploaded plugin): a PHP file with "Plugin Name:", a theme style.css, a manifest.json. */
function detectFromFiles(root) {
  if (!root || !fs.existsSync(root)) return null;
  const top = fs.readdirSync(root);
  const head = (f) => fs.readFileSync(path.join(root, f), 'utf8').slice(0, 4000);
  if (top.some((f) => /\.php$/i.test(f) && /Plugin Name\s*:/i.test(head(f)))) {
    const all = top.filter((f) => /\.php$/i.test(f)).map(head).join('\n');
    return PLATFORMS.find((p) => p.id === (/woocommerce|WC_/i.test(all) ? 'woocommerce' : 'wp-plugin'));
  }
  if (top.includes('style.css') && /Theme Name\s*:/i.test(head('style.css'))) return PLATFORMS.find((p) => p.id === 'wp-theme');
  if (top.includes('manifest.json') && /"manifest_version"/.test(head('manifest.json'))) return PLATFORMS.find((p) => p.id === 'chrome-extension');
  return null;
}

const CODE_FILE = /\.(php|js|jsx|ts|tsx|mjs|py|rb|go|java|cs|css|scss|html?|vue|svelte|json)$/i;
/** "rebuild THIS plugin", "add payment to my uploaded code": the request is about code you uploaded. */
const ABOUT_EXISTING = (t) => /\b(this|these|that|the|my|our|attached|uploaded|existing|above)\b[^.\n]{0,40}\b(plugin|code|project|app|theme|extension|script|site|website|files?|folder|repo(sitory)?|source)\b/i.test(t) && /\b(rebuild|rewrite|re-?make|modify|change|update|fix|improve|extend|add|convert|upgrade|refactor|port|continue|finish)\b/i.test(t);

/**
 * The code you uploaded to this chat's workspace: the newest folder with code files (an unpacked zip or a
 * copied folder), else the code files in uploads/. Projects the crew made itself (docs/ARCHITECTURE.md) are skipped.
 */
function findUploadedSource(dir, exclude = []) {
  if (!dir || !fs.existsSync(dir)) return null;
  const cands = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const p = path.join(dir, e.name);
    if (exclude.includes(p) || fs.existsSync(path.join(p, 'docs', 'ARCHITECTURE.md'))) continue;
    // an archive often unpacks into one folder: use that folder
    const kids = fs.readdirSync(p, { withFileTypes: true });
    const inner = e.name !== 'uploads' && kids.length === 1 && kids[0].isDirectory() ? path.join(p, kids[0].name) : p;
    const code = listFiles(inner, (f) => CODE_FILE.test(f) && !/[\\/](node_modules|vendor)[\\/]/.test(f));
    if (code.length) cands.push({ path: inner, files: code.length, mtime: fs.statSync(p).mtimeMs, uploads: e.name === 'uploads' });
  }
  cands.sort((a, b) => (a.uploads === b.uploads ? b.mtime - a.mtime : a.uploads ? 1 : -1));
  return cands[0] || null;
}

/** The existing main plugin file (a top-level PHP file with "Plugin Name:"), or null. */
function mainPluginFile(root) {
  if (!root || !fs.existsSync(root)) return null;
  return fs.readdirSync(root).find((f) => /\.php$/i.test(f) && fs.statSync(path.join(root, f)).isFile() && /Plugin Name\s*:/i.test(fs.readFileSync(path.join(root, f), 'utf8').slice(0, 4000))) || null;
}

/** Required files that are missing (an existing main plugin file counts, whatever its name). */
function missingRequired(platform, root, slug) {
  if (!platform || !platform.required) return [];
  const main = platform.php ? mainPluginFile(root) : null;
  return platform.required(slug).filter((f) => !(main && f === `${slug}.php`) && !fs.existsSync(path.join(root, f)));
}

/** Files listed in the plan's "## Files" section (`path` — purpose) that don't exist yet. */
function missingPlanned(plan, root) {
  const sec = (/##\s*Files[^\n]*\n([\s\S]*?)(\n##\s|$)/i.exec(String(plan || '')) || [])[1] || '';
  const out = [];
  for (const line of sec.split('\n')) {
    const m = /^[\s>*\-+\d.|]*`?([A-Za-z0-9_.\-/]+\.[A-Za-z0-9]{1,6})`?/.exec(line);
    if (!m) continue;
    const f = m[1].replace(/^\.?\//, '');
    if (/^(docs|design)\//.test(f) || f.includes('..')) continue;
    if (!fs.existsSync(path.join(root, f)) && !out.includes(f)) out.push(f);
  }
  return out.slice(0, 20);
}

module.exports = { PLATFORMS, mainPluginFile, detectPlatform, detectFromFiles, findUploadedSource, ABOUT_EXISTING, missingRequired, missingPlanned, productSlug, wpChecks, listFiles };
