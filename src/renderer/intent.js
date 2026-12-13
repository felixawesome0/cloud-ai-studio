'use strict';
// Understands what a chat message asks for, so one chat box does everything:
//   chat · image (make a picture) · edit (change a picture) · vision (question about a picture) ·
//   video · design (presentation, Word document, poster/flyer/post, website, logo) · agent (tasks on this PC).
// Rules only (instant, no extra AI call); anything unclear stays a normal chat.

(function (root) {
  const CREATE = '(make|create|generate|design|draw|paint|sketch|render|build|write|draft|produce|prepare|compose|put together|come up with|give me|show me|i need|i want|i\'d like|help me (make|create|write|design|build|prepare))';
  const POLITE = '^(?:hey[, ]+|hi[, ]+|ok(?:ay)?[, ]+)?(?:please\\s+)?(?:(?:can|could|would|will) you\\s+(?:please\\s+)?|i (?:need|want) you to\\s+|let\'?s\\s+)?';
  const RX_CREATE_START = new RegExp(`${POLITE}${CREATE}\\b`, 'i');
  const RX_CREATE_ANY = new RegExp(`\\b${CREATE}\\b`, 'i');
  const QUESTION_START = /^(what|who|where|when|why|how|which|whose|is|are|was|were|does|do|did|should|explain|tell me about|define|compare)\b/i;

  const DESIGN = [
    { kind: 'site', rx: /\b(web ?site|landing ?page|web ?page|home ?page|html page|portfolio site)\b/i },
    { kind: 'logo', rx: /\b(logo|logotype|brand mark|wordmark)\b/i },
    { kind: 'deck', rx: /\b(presentation|slide ?deck|slides|slideshow|power ?point|pptx|pitch deck|keynote deck)\b/i },
    {
      kind: 'graphic',
      rx: /\b(poster|flyer|flier|banner|instagram (post|story)|social media (post|graphic)|facebook (post|cover)|linkedin (post|banner)|youtube thumbnail|thumbnail|business card|invitation|invite card|infographic|certificate|greeting card|menu card)\b/i,
    },
    { kind: 'doc', rx: /\b(word (doc|document|file)|docx|\.doc\b|document|report|r[ée]sum[ée]|\bcv\b|cover letter|business plan|proposal|memo|white ?paper|manual|handbook|guide document|brochure|formal letter|essay document)\b/i },
  ];
  const IMAGE_NOUN = /\b(image|picture|pic|photo|photograph|illustration|drawing|painting|artwork|art piece|wallpaper|portrait|sketch|render|avatar|icon|cartoon|anime|digital art|concept art)s?\b/i;
  const VIDEO_NOUN = /\b(video|clip|animation|animated|movie|film|footage|gif)\b/i;
  const EDIT_VERB = /^(please\s+|can you\s+|could you\s+)?(make|change|turn|convert|remove|erase|delete|add|put|replace|swap|edit|transform|apply|colou?r|recolou?r|paint|redraw|re-?imagine|restyle|style|brighten|darken|blur|sharpen|enhance|fix|clean|set|place|insert|get rid of|crop|zoom|give (it|her|him|them))\b/i;
  const REFERS_TO_IMAGE = /\b(it|this|that|the (image|picture|photo|pic|drawing|background|sky|person|car|man|woman|dog|cat)|her|him|them)\b/i;
  const AGENT = [
    /(github\.com|gitlab\.com|bitbucket\.org)\//i,
    /\b(clone|download|pull)\b.*\b(repo|repository|project)\b/i,
    /\b(build|compile|run|start|launch|install|set ?up)\b.*\b(repo|repository|project|app|application|server|program)\b.*\b(on (my|this) (pc|computer|machine|laptop)|locally|from (github|gitlab))\b/i,
    /\b(build|compile)\b\s+(and (run|start)\s+)?(the |this |my |that )?(repo|repository|project|app|code)\b/i,
    /\b(open|list|find|search|organi[sz]e|sort|move|rename|copy|delete|clean ?up|zip|unzip)\b.*\b(files?|folders?|downloads|desktop|documents|directory|pdfs?|photos on my)\b/i,
    /\b(run|execute)\b.*\b(command|powershell|script|terminal)\b/i,
    /\binstall\b\s+(git|node(\.js)?|python|npm|pip|dotnet|\.net|rust|cargo|go|java|cmake|docker|vs ?code)\b/i,
    /\bon (my|this) (pc|computer|laptop|machine)\b/i,
    // file and media jobs done with tools on this PC (installed automatically when missing)
    /\b(convert|compress|resize|merge|combine|split|extract|transcribe|download|scrape|crop|trim|rotate|watermark|ocr|batch[- ]?rename|back ?up|unzip|zip|encrypt|decrypt|shrink|reduce the size of)\b.*\b(files?|pdfs?|videos?|mp4|mov|mkv|mp3|wav|m4a|audio|songs?|images?|photos?|pictures|jpe?gs?|pngs?|heic|folders?|youtube|tiktok|website|web ?page|csv|docx?|spreadsheets?|xlsx|zip|archive|playlist|subtitles?)\b/i,
    /^(?:please\s+)?(?:(?:can|could) you\s+)?(install|download and install|set ?up)\s+(?!a\b|an\b|the\b)[\w .+#-]{2,40}$/i,
    /\b(run|execute)\b.*\b(this |the |my )?(code|python|script|program|notebook)\b/i,
    // connected apps: GitHub, Notion, Slack, Google Drive
    /\b(post|send|share|announce|message)\b.*\b(on|to|in)\s+(slack|#[\w-]+)\b/i,
    /\b(open|create|file|raise|make)\b.*\bgithub issues?\b|\bgithub issues?\b.*\b(for|about)\b/i,
    /\b(upload|save|put|copy|send)\b.*\b(to|on|in)\s+(my\s+)?(google\s+)?drive\b/i,
    /\b(create|make|write|add|save)\b.*\b(notion)\b|\bin notion\b/i,
    /\b(list|show)\b.*\bmy (github )?repos(itories)?\b/i,
  ];

  // the tool crew (architect → designer → coder → tester → debugger): software parts that need planning and tests
  const CREW_SOFT = /\b(plug-?ins?|add-?ons?|extensions?(?! cord)|integrations?|modules?|sdks?|librar(y|ies)|packages?|widgets?|micro-?services?|middleware|payment (gateways?|systems?|modules?|forms?|flows?|processing|integrations?)|checkout (system|flow|module|page)|wordpress plugin|woocommerce|shopify app)\b/i;
  const CREW_HINT = /\b(with (unit |automated )?tests|test (it|everything)|architecture|architect|debug it|production[- ]ready)\b/i;
  // e-mail templates (designed, logo found on the web, saved as .eml)
  const CREW_EMAIL = /\b(e-?mail|newsletter|mail)\s+(templates?|designs?|layouts?|campaigns?|signatures?)\b|\.eml\b|\beml file\b|\bhtml e-?mail\b/i;
  // "save it to D:\Mail", "copy the files to my Desktop"
  const SAVE_TO = /^(?:please\s+)?(?:(?:can|could) you\s+)?(save|copy|put|export|store|move)\s+(it|this|that|them|these|everything|all( of)? (it|them)|the (\w+ )?(files?|e-?mails?|eml|templates?|results?|projects?|apps?|plugins?|documents?|outputs?|designs?|code|zip))\b[^]*?\b(to|in|into|on)\s+(?<target>(?:[a-z]:\\|\\\\)\S.*|(?:my |the )?(?:desktop|documents|downloads|pictures)\b.*|[a-z]:\s*$|[a-z] drive\b.*)$/i;

  /**
   * A goal big enough for an agent team (used when "Auto agents" is on): an instruction that asks for two or
   * more different kinds of result, e.g. research + a website + a pricing spreadsheet.
   */
  const TEAM_PARTS = [
    /\b(research|investigate|compare|market (study|analysis)|competitors?|sources|find out)\b/i,
    /\b(website|web ?site|landing page|web ?app|app|plugin|code|script|api|backend)\b/i,
    /\b(spreadsheet|excel|workbook|xlsx|pricing (table|sheet)|budget|financial model)\b/i,
    /\b(presentation|slides?|deck|pitch)\b/i,
    /\b(report|document|word file|docx|proposal|business plan|brief|article)\b/i,
    /\b(logo|poster|flyer|banner|image|picture|illustration|graphic)\b/i,
  ];
  function teamGoal(text) {
    const t = String(text || '');
    if (/\b(agent team|team of agents|use (the |a )?team|multiple agents)\b/i.test(t)) return true;
    if (QUESTION_START.test(t) || /\?\s*$/.test(t) || t.length < 40) return false;
    return TEAM_PARTS.filter((r) => r.test(t)).length >= 2;
  }

  // jobs on files the chat already has in its workspace
  const WS_TASK = /^(zip|unzip|extract|decompress|compress|archive|pack|unpack|convert|rename|merge|combine|split|clean|tidy|sort|filter|dedupe|de-?duplicate|chart|plot|graph|visuali[sz]e|analy[sz]e|calculate|compute|count|export|save|write|create|make|generate|edit|modify|update|fix|change|replace|resize|crop|compare|join|organi[sz]e|move|copy|delete|remove|run|test|build|turn)\b/i;
  const WS_OBJECT = /\b(it|them|this|these|those|that|the (files?|folders?|zip|archive|data|dataset|csv|tsv|json|spreadsheets?|sheets?|workbook|tables?|columns?|rows?|code|project|scripts?|pdfs?|documents?|docs?|images?|pictures?|photos?|uploads?|attachments?|results?|outputs?|report|text|audio|video|transcript)|my (files?|data|uploads?|project|code)|(files?|folders?|zip|archive|csv|xlsx|excel|json|pdf|docx|chart|graph|plot|report|summary|table)\b|\.\w{2,4}\b)/i;

  const pick = (re, t) => (re.exec(t) || [])[1];

  function designOptions(kind, t) {
    const o = {};
    if (kind === 'deck') {
      const n = Number(pick(/\b(\d{1,2})[- ]?(?:slides?|pages?)\b/i, t));
      if (n >= 3 && n <= 30) o.slides = n;
    }
    if (kind === 'doc') {
      o.docType = /r[ée]sum[ée]|\bcv\b/i.test(t) ? 'resume' : /cover letter|letter/i.test(t) ? 'letter' : /business plan/i.test(t) ? 'plan' : /proposal/i.test(t) ? 'proposal' : /brochure/i.test(t) ? 'brochure' : /guide|manual|handbook/i.test(t) ? 'guide' : /essay|article/i.test(t) ? 'essay' : 'report';
      if (/\b(short|brief|one[- ]page|1[- ]page)\b/i.test(t)) o.length = 'short';
      else if (/\b(long|detailed|in[- ]depth|comprehensive|thorough)\b/i.test(t)) o.length = 'long';
    }
    if (kind === 'graphic') {
      o.format = /instagram story|story|reel/i.test(t) ? 'instagram-story' : /youtube|thumbnail/i.test(t) ? 'youtube-thumbnail' : /facebook cover/i.test(t) ? 'facebook-cover' : /linkedin/i.test(t) ? 'linkedin-banner' : /business card/i.test(t) ? 'business-card' : /invitation|invite/i.test(t) ? 'invitation' : /flyer|flier/i.test(t) ? 'flyer' : /poster|certificate|infographic|menu/i.test(t) ? 'poster' : 'instagram-post';
    }
    if (kind === 'deck' && /\b(research(ed)?|with (sources|references|citations)|statistics|latest (data|figures)|facts and figures)\b/i.test(t)) o.research = true;
    const tone = pick(/\b(formal|professional|casual|friendly|playful|fun|bold|elegant|minimal(?:ist)?|modern|luxur(?:y|ious)|corporate)\b/i, t);
    if (tone) o.tone = tone.toLowerCase();
    return o;
  }

  /**
   * @param {string} text
   * @param {{attachedImages?: number, recentImage?: boolean, attachedDocs?: number}} ctx
   * @returns {{kind: 'chat'|'image'|'edit'|'vision'|'video'|'design'|'agent', design?: string, options?: object, reason: string}}
   */
  // Picture tools that need no painting: cut-out, upscale, expand
  const TOOLS = [
    { tool: 'bgremove', rx: /\b(remove|delete|erase|get rid of|take out|cut out|drop)\b.{0,30}\b(background|bg)\b|\btransparent (background|png)\b|\bbackground (transparent|see-through)\b|\bcut ?out the (subject|person|object)\b|\bbackground remov/i },
    { tool: 'upscale', rx: /\b(upscale|up-?res|enhance (the )?(resolution|quality|image|photo|picture)|increase (the )?resolution|higher resolution|super[- ]?resolution|enlarge|make (it|this|the (image|photo|picture)) (hd|4k|8k|sharper|clearer|bigger|larger|high[- ]?res(olution)?))\b/i },
    { tool: 'outpaint', rx: /\b(expand|extend|outpaint|zoom out|widen|uncrop|make (it|this|the (image|photo|picture)) wider)\b/i },
  ];

  // ---- every studio from the chat: apps, films, academic writing, plagiarism, follow-up changes, commands
  const APP_NOUN = /\b(apps?|applications?|web ?apps?|games?|calculators?|to-?do( list)?|timers?|trackers?|dashboards?|(rest |graphql )?apis?|backends?|chat ?bots?|bots?|crm|pwa|browser extensions?|inventory system|management system|booking system|portal|software|program|quiz|planner|converter|generator tool|tool)\b/i;
  const PLATFORM = /\b(android|ios|iphone|mobile|phone|web|desktop|windows|react|vite|vue|next(\.js)?|flask|django|fastapi|python|node(\.js)?|express|electron|flutter|expo|c#|\.net|dotnet|simple|basic|small|little|new|full[- ]?stack|nice|beautiful|modern|working|complete|cool|fun)\b/gi;
  const WRITING = /\b(final[- ]year project|project (work|report)|research project|undergraduate project|(masters?|msc|ma|phd|doctoral|postgraduate|undergraduate|bsc|hnd)?\s*(thesis|dissertation)|research paper|term paper|seminar paper|journal article|academic (essay|paper|article)|lab(oratory)? report|literature review|assignment)\b/i;
  const PLAG = /\bplagiari[sz]\w*|\bturnitin\b|\boriginality (check|report|score)\b|\bsimilarity (check|report|score)\b|\bcopied (from|online)\b/i;
  const HELP = /^(\/help|\/\?|help\s*[.!?]*$|what (else )?can you do|what are you able to do|what do you do|how do i use (this|you|this app)|what (features|commands) (do you have|are there)|show (me )?(the |all )?(commands|features))\b/i;
  const FILM_WORDS = /\b(explainer|story|stories|documentary|advert|advertisement|ad|commercial|promo|trailer|tutorial|short film|movie|film|episode|vlog|narrat\w*|voice-?over|storyboard|scenes|about)\b/i;
  const CHANGE = /^(?:(?:please|now|also|and|then|ok(?:ay)?|great|nice|cool)[,!]?\s+)*(?:(?:can|could|would|will) you\s+(?:please\s+)?|i (?:want|need) you to\s+|let'?s\s+)?(add|make|change|turn|remove|delete|drop|replace|swap|edit|fix|update|use|put|move|rename|set|style|restyle|redesign|improve|include|insert|show|hide|increase|decrease|shorten|lengthen|extend|translate|convert|connect|let|allow|give|split|merge|center|centre|align|switch|redo|rewrite|reword|enlarge|shrink|darken|lighten|brighten|colou?r|animate|swap)\b/i;
  const ALWAYS_CHANGE = /^(?:(?:please|now|also|and|then)\s+)*(?:(?:can|could|would) you\s+)?(add|insert|put|include|remove|delete|drop|replace|rename|fix)\b/i;
  const PROBLEM = /\b(blank( page| screen)?|white screen|errors?|not working|doesn'?t (work|load|show|open|start|run)|does not (work|load|show|open|start|run)|isn'?t working|broken|bug(gy)?|crash(es|ed)?|nothing (happens|shows)|won'?t (load|start|run|open)|failed|(is|are) (wrong|incorrect|missing)|wrong (total|number|value|formula)s?)\b/i;
  const RUN_IT = /^(?:please\s+)?(?:(?:can|could) you\s+)?(run|start|launch|open|preview|test|show)\s+(it|the app|this|my app|the project|the game)\b/i;
  const RENDER_IT = /^(?:please\s+)?(?:(?:can|could) you\s+)?(render|export|produce|make|create)\s+(it|the video|the film|this|now|the movie)\b|^render\b/i;
  const DEPLOY = /\b(deploy|publish|host|put (it )?online|go live|make it live)\b/i;
  const SHEET = /\b(excel( sheet| file| workbook| spreadsheet| template)?|spreadsheets?|xlsx|workbooks?|worksheets?|google sheets?|budget sheet|balance sheet|time ?sheet)\b/i;
  const OPEN_IT = /^(?:please\s+)?(?:(?:can|could) you\s+)?(open|preview|show|display|view|load)\s+(it|this|that|the (file|document|sheet|spreadsheet|workbook|deck|presentation))\b/i;
  const ARTICLE_NEW =/\b(a|an|another|some|new|\d+)\s+(?:[\w-]+\s+){0,3}?/i;

  const title = (s) => s.replace(/\b\w/g, (c) => c.toUpperCase());
  const deployTarget = (t) => (/github ?pages/i.test(t) ? 'github-pages' : /vercel/i.test(t) ? 'vercel' : /netlify/i.test(t) ? 'netlify' : /docker/i.test(t) ? 'docker' : /\b(server|vps|ssh|ftp|my host(ing)?)\b/i.test(t) ? 'server' : null);

  function appTemplate(t) {
    if (/\bflutter\b/i.test(t)) return 'flutter';
    if (/\b(android|ios|iphone|mobile app|phone app|expo|react native)\b/i.test(t)) return 'expo';
    if (/\b(electron|desktop|windows app|pc app)\b/i.test(t)) return 'electron';
    if (/\b(flask|django|fastapi|python)\b/i.test(t)) return 'python';
    if (/\b(c#|\.net|dotnet|asp\.net|blazor)\b/i.test(t)) return 'dotnet';
    if (/\bnext(\.js)?\b/i.test(t)) return 'next';
    if (/\bvue\b/i.test(t)) return 'vue';
    if (/\b(react|vite)\b/i.test(t) || (/\bweb ?app\b/i.test(t) && /\b(log ?in|sign[- ]?(in|up)|database|accounts?|auth\w*|users)\b/i.test(t))) return 'react';
    if (/\b((rest |graphql )?api|backend|express|node(\.js)?|server)\b/i.test(t)) return 'node';
    return 'website';
  }

  /** "build me a todo app with dark mode" → "Todo App"; "an android app for tracking expenses" → "Tracking Expenses App". */
  function appName(t) {
    let s = String(t || '').replace(/^\/\w+\s*/, '').replace(/[“”"']/g, '').replace(new RegExp(POLITE, 'i'), '').replace(new RegExp(`^${CREATE}\\s+`, 'i'), '').replace(/^(me|us)\s+/i, '');
    s = s.replace(/^(a|an|the|my|our|some)\s+/i, '');
    const noun = APP_NOUN.exec(s);
    let base = noun ? s.slice(0, noun.index + (/^(apps?|applications?|web ?apps?|(rest |graphql )?apis?|backends?|software|program)$/i.test(noun[0]) ? 0 : noun[0].length)) : s.split(/\s+(with|that|which|where|to|using|in)\s+/i)[0];
    base = base.replace(PLATFORM, ' ').replace(/\b(a|an|the|for|my|our)\b/gi, ' ').replace(/\s+/g, ' ').trim();
    if (!base || !/[a-z]/i.test(base)) {
      const f = /\bfor (?:my |our |a |an |the )?(.+?)(?:\s+(?:with|that|which|using|in)\s+|[,.!?]|$)/i.exec(s);
      base = f ? f[1] : '';
    }
    base = base.replace(/[^\w\s-]/g, '').split(/\s+/).filter(Boolean).slice(0, 4).join(' ');
    if (!base) return 'My App';
    return title(/\b(game|bot)$/i.test(base) ? base : `${base} App`).replace(/\bApi\b/g, 'API').replace(/\bApp App$/, 'App');
  }

  function filmOptions(t) {
    const o = {};
    const m = /(\d+(?:\.\d+)?)\s*(?:-|\s)?(minutes?|mins?|seconds?|secs?|s)\b/i.exec(t);
    if (m) {
      const secs = Number(m[1]) * (/^m/i.test(m[2]) ? 60 : 1);
      if (secs > 0) {
        o.seconds = Math.min(1800, secs);
        o.shots = Math.max(1, Math.min(120, Math.round(secs / 5)));
      }
    }
    o.aspect = /\b(vertical|portrait|tiktok|reels?|shorts|9:16|instagram story|whatsapp status)\b/i.test(t) ? '9:16' : /\b(square|1:1)\b/i.test(t) ? '1:1' : '16:9';
    const look = /\b(cartoon|anime|2d|hand[- ]drawn)\b/i.test(t) ? 'anim2d' : /\b(pixar|3d anim\w*|animated film)\b/i.test(t) ? 'anim3d' : /\b(motion graphics?|explainer|infographic)\b/i.test(t) ? 'motion' : /\b(realistic|real[- ]life|cinematic|live[- ]action)\b/i.test(t) ? 'realistic' : null;
    if (look) o.type = look;
    o.voice = !/\b(no (voice|narration)|silent|without (voice|narration))\b/i.test(t);
    return o;
  }

  function writingOptions(t) {
    const o = {};
    const topic = /\b(?:on|about|titled|entitled|topic:?)\s+["“]?(.+?)["”]?\s*$/i.exec(t);
    o.topic = (topic ? topic[1] : t.replace(WRITING, '').replace(new RegExp(`${POLITE}${CREATE}`, 'i'), ''))
      .replace(/,?\s*(?:in|using|with)?\s*(apa|mla|harvard|ieee|chicago)( \d+\w*)?( style| referencing| format| citations?)?\s*$/i, '')
      .replace(/,?\s*(for|at)\s+(masters?|msc|phd|undergraduate|postgraduate|secondary|high school)( level)?\s*$/i, '')
      .replace(/^(write|my)\s+/i, '')
      .replace(/[.!]+$/, '')
      .trim();
    o.type = /thesis|dissertation/i.test(t) ? 'thesis' : /research paper|journal|academic (paper|article)/i.test(t) ? 'paper' : /lab(oratory)? report/i.test(t) ? 'lab' : /term paper|assignment|seminar paper/i.test(t) ? 'assignment' : /academic essay/i.test(t) ? 'essay' : 'project';
    o.level = /\b(masters?|msc|m\.sc|\bma\b|phd|ph\.d|doctoral|postgraduate|mba)\b/i.test(t) ? 'postgraduate' : /\b(secondary|high school|ss[123]|waec|gcse)\b/i.test(t) ? 'secondary' : 'undergraduate';
    o.style = (/\b(apa|mla|harvard|ieee|chicago)\b/i.exec(t) || [])[1];
    o.style = o.style ? o.style.toLowerCase() : 'apa';
    if (/\b(short|brief)\b/i.test(t)) o.length = 'short';
    else if (/\b(long|detailed|comprehensive|in[- ]depth)\b/i.test(t)) o.length = 'long';
    return o;
  }

  const SLASH = {
    studio: 'studio', app: 'app', build: 'app', code: 'app', film: 'film', movie: 'film', story: 'film', video: 'video', clip: 'video',
    image: 'image', picture: 'image', draw: 'image', edit: 'edit',
    deck: 'design:deck', slides: 'design:deck', presentation: 'design:deck', doc: 'design:doc', word: 'design:doc', report: 'design:doc',
    poster: 'design:graphic', flyer: 'design:graphic', graphic: 'design:graphic', site: 'design:site', website: 'design:site', logo: 'design:logo',
    excel: 'sheet', sheet: 'sheet', spreadsheet: 'sheet', xlsx: 'sheet', powerpoint: 'design:deck', ppt: 'design:deck', pptx: 'design:deck', docx: 'design:doc',
    research: 'research', project: 'writing', thesis: 'writing', paper: 'writing', write: 'writing', plagiarism: 'plag', plag: 'plag',
    agent: 'agent', pc: 'agent', task: 'agent', do: 'agent', install: 'install', script: 'agent', python: 'agent', deploy: 'deploy', run: 'run', render: 'render', change: 'change', chat: 'chat', web: 'web', help: 'help',
    stopgpu: 'gpu-stop', gpustop: 'gpu-stop', stopgpus: 'gpu-stop', freegpu: 'gpu-free',
    crew: 'crew', team: 'team', agents: 'team', plugin: 'crew', email: 'crew-email', eml: 'crew-email', save: 'save-to',
  };
  // "stop the GPU", "stop all GPUs", "shut down my colab runtime", "free the GPU memory"
  const GPU_STOP = /^(please\s+)?(stop|kill|shut\s?down|turn\s+off|end|cancel|halt)\s+(all\s+)?(the\s+|my\s+|every\s+)?(gpus?|gpu\s+(activity|work|usage|sessions?|jobs?)|colab\s+(runtimes?|gpus?)|kaggle\s+(sessions?|gpus?)|render\s+workers?|everything\s+on\s+(the\s+|my\s+)?gpus?)\b/i;
  const GPU_FREE = /^(please\s+)?(free|clear|release|empty)\s+(up\s+)?(the\s+|my\s+)?gpu(\s+memory|\s+ram|\s+vram)?\b/i;

  /** A "/command rest" message: always means that studio, whatever the words. */
  function slashIntent(t, ctx) {
    const m = /^\/([a-z]+)\b\s*([\s\S]*)$/i.exec(t);
    if (!m) return null;
    const cmd = SLASH[m[1].toLowerCase()];
    const rest = m[2].trim();
    const base = { text: rest, command: m[1].toLowerCase() };
    if (!cmd) return { kind: 'chat', reason: `unknown command /${m[1]}`, ...base, text: t };
    const last = ctx.last;
    if (cmd === 'help') return { kind: 'help', reason: 'help', ...base };
    if (cmd === 'crew') return { kind: 'crew', crew: 'software', reason: 'command', ...base };
    if (cmd === 'team') return { kind: 'team', reason: 'agent team', ...base };
    if (cmd === 'crew-email') return { kind: 'crew', crew: 'email', reason: 'command', ...base };
    if (cmd === 'save-to') return { kind: 'save-to', target: rest.replace(/^(to|in|into)\s+/i, ''), reason: 'command', ...base };
    if (cmd === 'chat') return { kind: 'chat', reason: 'command', ...base };
    if (cmd === 'web') return { kind: 'chat', web: true, reason: 'web search', ...base };
    if (cmd === 'app') return { kind: 'app', template: appTemplate(rest), name: appName(rest), reason: 'command', ...base };
    if (cmd === 'sheet') return { kind: 'sheet', reason: 'command', ...base };
    if (cmd === 'film') return { kind: 'film', options: filmOptions(rest), reason: 'command', ...base };
    if (cmd === 'writing') return { kind: 'writing', options: writingOptions(`${{ thesis: 'thesis', paper: 'research paper' }[m[1].toLowerCase()] || 'project'} on ${rest}`), reason: 'command', ...base };
    if (cmd === 'research') return { kind: 'design', design: 'deck', options: { ...designOptions('deck', rest), research: true }, reason: 'command', ...base };
    if (cmd.startsWith('design:')) {
      const d = cmd.slice(7);
      return { kind: 'design', design: d, options: designOptions(d, rest), reason: 'command', ...base };
    }
    if (cmd === 'deploy') return last === 'app' || !last ? { kind: 'app-deploy', target: deployTarget(rest), reason: 'command', ...base } : { kind: 'chat', reason: 'nothing to deploy', ...base };
    if (cmd === 'run') return { kind: 'app-run', reason: 'command', ...base };
    if (cmd === 'render') return { kind: 'film-render', reason: 'command', ...base };
    if (cmd === 'change') return last && ['app', 'design', 'film', 'office'].includes(last) ? { kind: `${last}-change`, reason: 'command', ...base } : { kind: 'chat', reason: 'nothing to change yet', ...base, text: rest || t };
    if (cmd === 'edit') return { kind: 'edit', reason: 'command', ...base };
    if (cmd === 'install') return { kind: 'agent', reason: 'install', ...base, text: `Install ${rest} on this PC (and anything it needs), then check it works.` };
    if (m[1].toLowerCase() === 'python' || m[1].toLowerCase() === 'script') return { kind: 'agent', reason: 'command', ...base, text: `Write and run a ${m[1].toLowerCase() === 'python' ? 'Python ' : ''}script to: ${rest}` };
    return { kind: cmd, reason: 'command', ...base };
  }

  /** "add a login page" right after the chat built an app changes that app (and the same for designs and films). */
  function followUp(t, ctx, question) {
    const last = ctx.last;
    if (!last) return null;
    // a brand-new thing ("make a picture of a dog", "create a presentation about AI") is not a change
    const nouns = [SHEET.source, APP_NOUN.source, IMAGE_NOUN.source, VIDEO_NOUN.source, ...DESIGN.map((d) => d.rx.source)].join('|');
    const brandNew = RX_CREATE_ANY.test(t) && new RegExp(`${ARTICLE_NEW.source}(?:${nouns})`, 'i').test(t) && !ALWAYS_CHANGE.test(t);
    if (brandNew) return null;
    const change = CHANGE.test(t) || ALWAYS_CHANGE.test(t);
    if (last === 'app') {
      if (DEPLOY.test(t) && !QUESTION_START.test(t.replace(/^(can|could|would) you\s+/i, ''))) return { kind: 'app-deploy', target: deployTarget(t), reason: 'publish the app' };
      if (RUN_IT.test(t)) return { kind: 'app-run', reason: 'run the app' };
      if (change || (PROBLEM.test(t) && !/^(what|why|how) (is|are|does|do)\b/i.test(t))) return { kind: 'app-change', reason: 'change the app' };
    }
    if (last === 'film') {
      if (RENDER_IT.test(t)) return { kind: 'film-render', reason: 'render the film' };
      if (change) return { kind: 'film-change', reason: 'change the storyboard' };
    }
    if (last === 'design' && change) return { kind: 'design-change', reason: 'change the design' };
    if (last === 'crew' && (change || (PROBLEM.test(t) && !/^(what|why|how) (is|are|does|do)\b/i.test(t)))) return { kind: 'crew-change', reason: 'change what the crew made' };
    if (last === 'office' && (change || (PROBLEM.test(t) && !/^(what|why|how)\b/i.test(t)))) return { kind: 'office-change', reason: 'change the file' };
    return null;
  }

  function detectIntent(text, ctx = {}) {
    const t = String(text || '').trim();
    const attachedImages = ctx.attachedImages || 0;
    if (t.startsWith('/')) {
      const s = slashIntent(t, ctx);
      if (s) return s;
    }
    if (SAVE_TO.test(t) && t.length < 240) return { kind: 'save-to', reason: 'save the files to a folder', target: SAVE_TO.exec(t).groups.target.trim().replace(/[.\s]+$/, '').replace(/^([a-z]) drive\b.*$/i, '$1:\\'), text: t };
    if (t.length < 90 && GPU_STOP.test(t)) return { kind: 'gpu-stop', reason: 'stop GPU activity', text: t };
    if (t.length < 90 && GPU_FREE.test(t)) return { kind: 'gpu-free', reason: 'clear GPU memory', text: t };
    if (HELP.test(t) && t.length < 60) return { kind: 'help', reason: 'what the chat can do' };
    // an attached Word / Excel / PowerPoint file: "add a total row", "fix the spelling", "open it"
    // "convert this spreadsheet to CSV / PDF": a file job for the agent, not an edit
    if (ctx.attachedOffice && /\b(to|into|as) (an? )?(csv|pdf|json|txt|text files?|html|markdown|png|jpe?g|images?|pictures)\b/i.test(t) && !QUESTION_START.test(t)) return { kind: 'agent', reason: 'convert the attached file' };
    if (ctx.attachedOffice && !(QUESTION_START.test(t) && !CHANGE.test(t) && !ALWAYS_CHANGE.test(t))) {
      if (!t || OPEN_IT.test(t)) return { kind: 'office-open', reason: 'open the attached file' };
      if (CHANGE.test(t) || ALWAYS_CHANGE.test(t) || PROBLEM.test(t)) return { kind: 'office-change', attached: true, reason: 'change the attached file' };
    }
    if (!attachedImages && ctx.last) {
      const f = followUp(t, ctx, QUESTION_START.test(t) || /\?\s*$/.test(t));
      if (f) return f;
    }
    if (PLAG.test(t) && (!(QUESTION_START.test(t) && !/^(is|are|was|does)\b/i.test(t)) || ctx.attachedDocs) && !/^what (is|are|does)\b/i.test(t)) return { kind: 'plag', reason: 'plagiarism check' };
    if (!t) return attachedImages ? { kind: 'vision', reason: 'picture without text' } : { kind: 'chat', reason: 'empty' };
    if ((attachedImages || ctx.recentImage) && !/\?\s*$/.test(t) && !QUESTION_START.test(t)) {
      const hit = TOOLS.find((x) => x.rx.test(t));
      if (hit) return { kind: 'edit', tool: hit.tool, scale: /\b(2x|x2|×2|double|twice)\b/i.test(t) ? 2 : 4, reason: `${hit.tool} the picture` };
    }
    const creates = RX_CREATE_START.test(t) || (RX_CREATE_ANY.test(t) && !QUESTION_START.test(t));
    const question = !creates && (QUESTION_START.test(t) || /\?\s*$/.test(t));

    // 0. the tool crew: e-mail templates, and software parts that need planning, a design, code, tests
    // (pictures attached to these requests are read by the crew's image reader)
    if (creates && CREW_EMAIL.test(t)) return { kind: 'crew', crew: 'email', reason: 'e-mail template (crew)' };
    if (creates && (CREW_SOFT.test(t) || (CREW_HINT.test(t) && APP_NOUN.test(t))) && !SHEET.test(t) && !DESIGN.some((d) => d.kind !== 'site' && d.rx.test(t.replace(CREW_SOFT, '')))) return { kind: 'crew', crew: 'software', reason: 'software crew' };
    if (ctx.last === 'crew' && attachedImages && !question) return { kind: 'crew-change', reason: 'change it to match the picture' };

    // 1. a picture is attached: bring it to life, change it, or answer about it
    if (attachedImages && !question && /\b(animate|bring (it|this|him|her|them|the \w+) to life|(turn|make|convert) (it|this|the (image|picture|photo|pic)) (in)?to (a |an )?(short )?(video|clip|animation|movie)|make (it|this|him|her|them) move)\b/i.test(t)) return { kind: 'video', reason: 'video from the attached picture' };
    if (attachedImages) {
      if (!question && (EDIT_VERB.test(t) || /\b(in the style of|into an? \w+ (painting|drawing|sketch|cartoon|style))\b/i.test(t))) return { kind: 'edit', reason: 'instruction for the attached picture' };
      if (!(creates && (DESIGN.some((d) => d.rx.test(t)) || VIDEO_NOUN.test(t)))) return { kind: 'vision', reason: 'question about the attached picture' };
    }
    // 2. tasks on this PC (repositories, files, commands)
    if (!question && AGENT.some((r) => r.test(t))) return { kind: 'agent', reason: 'task on this PC' };
    // the chat's workspace has files: doing something WITH them ("unzip it", "chart the sales", "convert them to PDF")
    if (ctx.workspaceFiles) {
      const ask = t.replace(/^(please\s+)?((can|could|would|will) you( please)?|i (want|need) you to|help me( to)?)\s+/i, '');
      const plainQuestion = /^(what|why|how|who|when|where|which|is|are|does|do|did|was|were|explain|tell me|summari[sz]e|describe|list)\b/i.test(ask) && !WS_TASK.test(ask);
      // "make a presentation / Excel sheet / app / video from it" stays with those studios
      const studioThing = /^(make|create|generate|write|build|turn)\b/i.test(ask) && (DESIGN.some((d) => d.rx.test(ask)) || SHEET.test(ask) || APP_NOUN.test(ask) || VIDEO_NOUN.test(ask) || IMAGE_NOUN.test(ask) || WRITING.test(ask));
      if (!plainQuestion && !studioThing && WS_TASK.test(ask) && WS_OBJECT.test(ask)) return { kind: 'agent', workspace: true, reason: 'work on the files in this chat' };
    }
    if (question && /(github\.com|gitlab\.com)\//i.test(t) && /\b(build|run|install|clone|download)\b/i.test(t)) return { kind: 'agent', reason: 'repository task' };
    // 3. made things
    if (creates) {
      // Excel workbooks ("a budget spreadsheet", "an excel sheet of my sales")
      if (SHEET.test(t) && !/\b(app|application|website|web ?app)\b/i.test(t.replace(SHEET, ''))) return { kind: 'sheet', reason: 'Excel workbook' };
      // academic writing (a project, thesis or paper with chapters and references)
      if (WRITING.test(t) && /\b(write|draft|prepare|compose|produce|generate|create|make|do|give me|help me (write|with))\b/i.test(t)) return { kind: 'writing', options: writingOptions(t), reason: 'academic writing' };
      // a design word wins over "video" ("a thumbnail for my cooking video" is a graphic)
      const designFirst = DESIGN.find((d) => d.rx.test(t));
      const noVideoGame = t.replace(/\bvideo ?games?\b/gi, 'game');
      if (VIDEO_NOUN.test(noVideoGame) && !designFirst && !/\b(script|transcript|summary|description|title|caption)s?\b/i.test(t)) {
        const o = filmOptions(t);
        // a story, an explainer, "about …" or a length of 10 s and more: the Video studio (storyboard, voices, many shots)
        if (FILM_WORDS.test(t) || (o.seconds && o.seconds >= 10)) return { kind: 'film', options: o, reason: 'video with a storyboard' };
        return { kind: 'video', reason: 'video request' };
      }
      // apps: whichever comes first, an app word or a design / picture word ("a logo for my app" is a logo)
      const appAt = APP_NOUN.exec(noVideoGame);
      if (appAt) {
        const others = [...DESIGN.map((d) => d.rx), IMAGE_NOUN].map((rx) => { const m = rx.exec(t); return m ? m.index : Infinity; });
        if (appAt.index < Math.min(...others)) return { kind: 'app', template: appTemplate(t), name: appName(t), reason: 'build an app' };
      }
      for (const d of DESIGN) {
        // documents only for document words ("write a report" yes, "write me an email" stays chat)
        if (d.rx.test(t)) {
          return { kind: 'design', design: d.kind, options: designOptions(d.kind, t), reason: `${d.kind} request` };
        }
      }
      if (IMAGE_NOUN.test(t) || /^(please\s+)?(draw|paint|sketch|illustrate)\b/i.test(t)) return { kind: 'image', reason: 'picture request' };
    }
    if (/^(an? |the )?(image|picture|photo|illustration|drawing|painting) of\b/i.test(t)) return { kind: 'image', reason: 'picture description' };
    if (/^(an? )?(excel( sheet| file| workbook)?|spreadsheet|workbook)\s+(for|of|to|with|that)\b/i.test(t)) return { kind: 'sheet', reason: 'Excel workbook' };
    // 4. "make it night time" right after a picture: keep editing that picture
    if (!question && ctx.recentImage && EDIT_VERB.test(t) && REFERS_TO_IMAGE.test(t) && !RX_CREATE_ANY.test(t.replace(EDIT_VERB, ''))) return { kind: 'edit', reason: 'change to the last picture' };
    if (!question && ctx.recentImage && /^(now |and |also |then )?(make|turn) (it|this|that|the (image|picture|photo))\b/i.test(t)) return { kind: 'edit', reason: 'change to the last picture' };
    return { kind: 'chat', reason: 'conversation' };
  }

  /** Does answering this need fresh information from the internet? (a chat message) */
  function needsWeb(text) {
    const t = String(text || '');
    if (/https?:\/\/\S+/i.test(t)) return true;
    if (/\b(search|google|look ?up|browse)\b/i.test(t)) return true;
    if (/\b(on|from) the (internet|web)\b|\bonline\b/i.test(t) && !/\bonline (course|class|game)s?\b/i.test(t)) return true;
    if (/\b(latest|newest|most recent|recent(ly)?|currently|current|today'?s?|tonight|yesterday|this (week|month|year)|right now|at the moment|breaking|news|headlines|as of)\b/i.test(t)) return true;
    if (/\b(price|prices|exchange rate|stock|share price|market cap|weather|forecast|temperature in|score|scores|fixtures|standings|election|release date|schedule|trending)\b/i.test(t)) return true;
    if (/\b(20(2[5-9]|3\d))\b/.test(t)) return true;
    if (/\bwho (won|is winning|leads|is the (current|new|president|ceo|prime minister|governor))\b/i.test(t)) return true;
    if (/\b(bitcoin|btc|ethereum|naira|usd to|dollar to|euro to)\b/i.test(t)) return true;
    return false;
  }

  const api = { detectIntent, designOptions, needsWeb, appTemplate, appName, filmOptions, writingOptions, teamGoal };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? window : globalThis);
