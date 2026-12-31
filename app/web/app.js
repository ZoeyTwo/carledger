/* 页面逻辑。依赖 deepal.js / store.js / ledger.js (全局 Deepal / Store / Ledger) */
'use strict';
(() => {
  const $ = id => document.getElementById(id);
  const fmt = (n, d = 0) => (n == null || !isFinite(n)) ? '--'
    : Number(n).toLocaleString('zh-CN', { minimumFractionDigits: d, maximumFractionDigits: d });
  const p2 = n => String(n).padStart(2, '0');
  const hm = ts => { const d = new Date(ts * 1000); return `${p2(d.getHours())}:${p2(d.getMinutes())}`; };
  const md = ts => { const d = new Date(ts * 1000); return `${d.getMonth() + 1}月${d.getDate()}日`; };
  const mdh = ts => `${md(ts)} ${hm(ts)}`;
  const dayKey = ts => { const d = new Date(ts * 1000); return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`; };
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ok = d => d && d.code === 0;
  // 写入统计数字: 放不下时逐步缩小字号(最低 18px), 保证不撑破所在卡片。按实际宽度判断, 不按字符数。
  // .cell 是 grid 的格子, 加了 min-width:0 才不会被过宽的内容顶开; 比较的是数字的自然宽度和卡片去掉内边距后的宽度
  const setStat = (id, text) => {
    const el = $(id), cell = el.parentNode;
    el.textContent = text; el.style.fontSize = '';
    const cs = getComputedStyle(cell);
    const room = cell.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    // 逐步缩小字号, 最低 18px。按"还放不下且没到下限"判断, 不限定次数: 主题的基准字号各不相同, 次数写死会在大字号的主题里缩不够
    for (let i = 0; i < 40 && el.scrollWidth > room && parseFloat(getComputedStyle(el).fontSize) > 18; i++) el.style.fontSize = (parseFloat(getComputedStyle(el).fontSize) - 2) + 'px';
  };
  // 车况页的三格: 数值在 <span> 里, 后面跟着单位小字。放不下时数值和单位一起缩小(最低 18px)
  const usable = cell => { const cs = getComputedStyle(cell); return cell.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight); };
  // 量文字的自然宽度, 不量整行: 行是块级元素, 宽度等于格子, 看不出文字放不放得下
  function fitUnit(row, room) {
    row.style.fontSize = '';
    const range = document.createRange();
    const need = () => { range.selectNodeContents(row); return Math.ceil(range.getBoundingClientRect().width); };
    // 最低 18px; 次数上限只是保险, 正常靠"放得下了"或"到下限了"退出
    for (let i = 0; i < 40 && need() > room && parseFloat(getComputedStyle(row).fontSize) > 18; i++) row.style.fontSize = (parseFloat(getComputedStyle(row).fontSize) - 2) + 'px';
  }
  // 格子还没显示出来时宽度是 0, 这时不适配(会把数字一路缩到最小), 等它有宽度了再说
  const fitCell = cell => {
    const row = cell.querySelector('.v'), room = usable(cell);
    if (row && room > 0 && row.textContent.trim() !== '--') fitUnit(row, room);
  };
  const setUnit = (id, text) => {
    const el = $(id), row = el.parentNode;
    el.textContent = text;
    fitCell(row.parentNode);
  };
  // 格子宽度变了(横竖屏切换、字体到位后重新排版)就按新宽度重新适配
  if (window.ResizeObserver) {
    const refit = new ResizeObserver(list => list.forEach(en => fitCell(en.target)));
    document.addEventListener('DOMContentLoaded', () => document.querySelectorAll('.hero .cell').forEach(cell => refit.observe(cell)));
  }

  // 深蓝用 255/254/8191/-1 表示"无效"
  const BAD = new Set([255, 254, 8191, -1]);
  function num(v, lo, hi) {
    if (v == null || v === '') return null;
    const f = Number(v);
    return (!isFinite(f) || BAD.has(f) || f < lo || f > hi) ? null : f;
  }

  const S = {
    token: '', carId: '', car: null,
    // 电池容量(kWh): 深蓝云端不提供。App 会用充电记录自动测算(capacityMeasured); 用户也可以在设置里填写(capacityManual),
    // 填写的值优先。两者都没有时不使用任何估计值。用于把电量百分比换算成度数。
    // 测算之前用标称容量 31.7 kWh(S07 增程), 之后用测算值; 用户不需要也不能手填
    settings: { capacityManual: 0, capacityMeasured: 0, measuredN: 0, tariff: Ledger.DEFAULT_TARIFF, oilPrice: 0, cmpFuel: 0 },
    timer: null, active: 'home',
    // 登录面板的来源: 'me' = 从"我的"页的登录按钮打开(登录成功后回到"我的"页), 其余为空
    loginFrom: '',
  };

  function toast(msg, ms = 2800) {
    const t = $('toast');
    t.textContent = msg; t.classList.add('show');
    clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), ms);
  }
  // 弹层打开期间锁住后面的页面: 手势只留给弹层。
  // 只靠 .sheet 的 overscroll-behavior 在 WebView 103 上不够——面板没有滚动余地时, 拖动仍会带着页面走,
  // 关掉面板后页面就停在错位的位置。
  // 做法: 有弹层打开时给 html 加 sheet-open(样式里是 overflow:hidden), 页面从根上不能滚动; 全部弹层关闭后回到打开时的位置。
  let pageLockY = null;
  const syncPageLock = () => {
    const open = !!document.querySelector('.mask.show');
    const restore = pageLockY;
    if (open) pageLockY = pageLockY === null ? window.scrollY : pageLockY;
    else pageLockY = null;
    document.documentElement.classList.toggle('sheet-open', open);
    // 全部弹层都关了: 回到打开弹层之前的位置
    if (restore !== null && !open) window.scrollTo(0, restore);
  };
  // 关闭面板: 先加 closing 播退出动画(面板滑下去、遮罩淡出), 播完才拿掉 show。期间页面仍然锁着, 免得面板还在时页面先跳回原位
  const closing = new Set(), closeSeq = {};
  const openSheet = id => {
    closeSeq[id] = (closeSeq[id] || 0) + 1;   // 作废上一次关闭: 关到一半又打开时, 那一轮的收尾不能再把面板关掉
    const m = $(id);
    m.classList.remove('closing'); closing.delete(id);
    m.classList.add('show'); syncPageLock();
  };
  const closeSheet = id => {
    const m = $(id);
    if (!m.classList.contains('show') || closing.has(id)) return;
    closing.add(id); m.classList.add('closing');
    const seq = closeSeq[id] = (closeSeq[id] || 0) + 1;
    const done = () => {
      if (closeSeq[id] !== seq) return;   // 这期间又打开过: 这一轮关闭作废
      m.classList.remove('show', 'closing'); closing.delete(id); syncPageLock();
    };
    // 只认遮罩自己的动画, 面板和里面元素的动画不算
    m.addEventListener('animationend', function f(e) {
      if (e.target !== m) return;
      m.removeEventListener('animationend', f); done();
    });
    // 系统开了"减少动效"时没有动画, 面板立刻退场(不留一段点不动的空档); 页面在后台收不到动画事件时也靠它收尾
    const noAnim = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    setTimeout(done, noAnim ? 0 : 400);
  };
  // overflow:hidden 挡不住程序发起的滚动(例如浏览器让输入框进入可见范围): 锁住期间页面一旦离开原位就拉回来
  window.addEventListener('scroll', () => { if (pageLockY !== null && window.scrollY !== pageLockY) window.scrollTo(0, pageLockY); }, { passive: true });
  // ---------- 键盘避让 ----------
  // 窗口是全屏沉浸模式, 系统不会因为键盘弹出而缩小页面。原生层量出键盘高度(css px)后调用这里, 由样式让弹层停在键盘上方
  window.__keyboard = px => {
    px = Math.max(0, +px || 0);
    document.documentElement.style.setProperty('--kb', px + 'px');
    if (px > 0) setTimeout(() => {
      // 键盘弹完后, 让正在输入的输入框滚到可见范围内。只滚动输入框所在的面板, 不滚动整个页面:
      // scrollIntoView 会把后面的页面也一起滚走, 键盘收起后页面就停在错位的位置
      const el = document.activeElement, sheet = el && el.closest('.sheet');
      if (!sheet) return;
      const box = sheet.getBoundingClientRect(), field = el.getBoundingClientRect();
      if (field.top < box.top + 8) sheet.scrollTop -= box.top + 8 - field.top;
      else if (field.bottom > box.bottom - 8) sheet.scrollTop += field.bottom - (box.bottom - 8);
    }, 150);
  };

  // ---------- 主题(皮肤) ----------
  // 每套皮肤是一个完整的外貌: 自己的底色材质、字体气质、线条语言和强调色, 不是只换颜色。外观(浅/深)由皮肤自带。
  const SKIN_KEY = 'dl:skin';
  const SKINS = ['ledger', 'instrument', 'receipt', 'stone', 'glass', 'metal'];
  const SKIN_DEFAULT = 'ledger';
  const SKIN_LIGHT = { ledger: true, stone: true, instrument: false, receipt: false, glass: false, metal: false };
  // 旧版本把"外观"和"主题色"分开存(dl:theme / dl:accent)。迁移一次: 之前用深色外观的迁到深色皮肤, 其余用默认皮肤
  function skinFromStorage() {
    let key = localStorage.getItem(SKIN_KEY);
    if (!SKINS.includes(key)) {
      const old = localStorage.getItem('dl:theme');
      key = old === 'dark' ? 'instrument' : SKIN_DEFAULT;
      if (key) localStorage.removeItem(SKIN_KEY);
      localStorage.removeItem('dl:theme'); localStorage.removeItem('dl:accent');
    }
    return key;
  }
  // "我的"页与各数据页按登录状态切换内容:
  //   没有凭证      -> "我的"页显示登录卡片, 数据页顶部显示预览提示
  //   有凭证但没连上车 -> 登录卡片和账号信息都不显示(正在连接, 或者这个账号下没有车)
  //   已连上车      -> 显示账号与车辆
  function syncGuest() {
    const out = !S.token, authedNow = !!(S.token && S.car);
    document.documentElement.classList.toggle('guest-mode', out);
    $('meOut').hidden = !out;
    $('acctBox').hidden = !authedNow;
    $('meIn').hidden = !authedNow;
  }
  function applySkin(key) {
    const root = document.documentElement;
    root.dataset.skin = key;
    root.dataset.theme = SKIN_LIGHT[key] ? 'light' : 'dark';   // 样式里少量按浅/深区分的规则仍读它
    // 让原生层同步状态栏图标颜色(浅色皮肤用深色图标), 并记下皮肤供下次启动时匹配底色
    const a = window.Android;
    if (a && typeof a.setLightBars === 'function') a.setLightBars(SKIN_LIGHT[key]);
    if (a && typeof a.setSkin === 'function') a.setSkin(key);
    document.querySelectorAll('#skinList [data-skin]').forEach(b => {
      const on = b.dataset.skin === key;
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', on ? 'true' : 'false');
    });
  }
  function skinInit() {
    applySkin(skinFromStorage());
  }

  // ---------- 启动 ----------
  // Android WebView 不支持 env(safe-area-inset-*): 在 App 内向原生层取状态栏/导航栏高度, 避免内容被系统栏遮挡
  function applyInsets() {
    const a = window.Android;
    if (!a || typeof a.insetTop !== 'function') return;
    const r = document.documentElement.style;
    r.setProperty('--sb', a.insetTop() + 'px');
    r.setProperty('--nb', a.insetBottom() + 'px');
  }

  function init() {
    skinInit();
    applyInsets();
    periodInit();
    buildTabbar();
    bindBase();
    $('skinList').addEventListener('click', e => {
      const b = e.target.closest('[data-skin]');
      if (!b || !SKINS.includes(b.dataset.skin)) return;
      localStorage.setItem(SKIN_KEY, b.dataset.skin);
      applySkin(b.dataset.skin);
    });
    S.token = Store.getToken();
    S.carId = localStorage.getItem('dl:carId') || '';
    try {
      S.settings = { capacityManual: 0, capacityMeasured: 0, measuredN: 0, tariff: Ledger.DEFAULT_TARIFF, oilPrice: 0, cmpFuel: 0, ...JSON.parse(localStorage.getItem('dl:settings') || '{}') };
      // 旧版本把容量存在 capacity 字段里(当时区分不了是填的还是测算的), 那个值不沿用
      delete S.settings.capacity;
    } catch (e) { /* 用默认值 */ }
    if (S.token) {
      if (localStorage.getItem('dl:needLogin')) resumeSession();
      else connect();
    } else syncGuest();
  }

  // 实际使用的电池容量(kWh): 用户填写的优先, 其次用 App 测算的; 都没有返回 0(表示未知)
  const capacityInUse = () => S.settings.capacityManual > 0 ? S.settings.capacityManual : S.settings.capacityMeasured;
  // 正在使用的容量来自哪里: 用户填写的 / App 测算的 / 还没有
  function capSource() {
    const st = S.settings;
    if (st.capacityManual > 0) return '你填写的值' + (st.capacityMeasured > 0 ? `（App 测算约 ${fmt(st.capacityMeasured, 1)} kWh）` : '');
    if (st.capacityMeasured > 0) return `App 根据 ${st.measuredN} 次充电记录测算`;
    return 'App 会在车辆充电时自动测算，也可以手动填写';
  }

  // 启动时恢复登录状态。上次运行中凭证失效过(留有标记)的, 先续期一次再用;
  // 否则直接连接, 连接时若凭证已过期, authed() 会自动续期。
  async function resumeSession() {
    $('hSub').textContent = '正在恢复登录…';
    const refresh = Store.getRefresh(), member = Store.getMember();
    let n = { ok: false };
    try { n = await Deepal.renewToken(refresh, member); } catch (e) { /* 续期出错时按失败处理 */ }
    localStorage.removeItem('dl:needLogin');
    if (n && n.ok && n.token) {
      S.token = n.token;
      toast(Store.setSession(n.token, n.refreshToken || refresh) ? '已自动续期登录' : '已续期，但登录状态没能保存到本机，下次启动需要重新登录');
    } else if (n && n.netFail) {
      // 续期请求没发出去(断网等): 不算登录失效, 留着凭证等网络恢复
      stopTimer(); $('hSub').textContent = '网络连接失败，正在重试'; syncGuest(); return;
    } else if (member) {
      // 续期被服务端拒绝: 会员凭证已失效, 不必再试连接(否则会再续期一次)
      needLogin('登录已过期，请重新登录');
      return;
    }
    return connect();
  }

  // 有 token 但还没选车: 自动拉车辆列表。只有一辆直接用, 多辆让用户选
  async function autoPickCar() {
    $('hSub').textContent = '正在获取车辆…';
    const r = await Deepal.cars(S.token);
    if (!ok(r) || !Array.isArray(r.data)) {
      // 断网或接口出错: 凭证还在, 不打开登录面板(登录面板只在没有凭证时才是下一步), 留在当前页等网络恢复
      $('hSub').textContent = '连接失败，点右上角刷新重试';
      syncGuest(); return tokenError(r);
    }
    const list = r.data.filter(c => c && c.belong === 'mine');
    if (!list.length) {
      // 登录状态还在, 但这个账号下没有车(车辆被解绑, 或换了一个没绑车的账号)。不是连接问题, 如实提示
      $('hSub').textContent = r.data.length ? '这个账号下只有别人共享的车' : '这个手机号还没有绑定车辆';
      $('hTitle').textContent = '车辆账本';
      syncGuest();
      return $('hSub').textContent;
    }
    if (list.length === 1) {
      S.carId = list[0].carId;
      localStorage.setItem('dl:carId', S.carId);
      return connect();
    }
    pickCar(list);
  }

  // 多辆车: 用底部弹层让用户选一辆
  function pickCar(list) {
    $('hSub').textContent = '请选择车辆';
    const m = $('mPick');
    $('pickList').innerHTML = list.map(c =>
      `<button class="pick" data-car="${esc(c.carId)}"><b>${esc(c.carName)}</b><span>${esc(c.seriesName)} · ${esc(c.plateNumber)}</span></button>`).join('');
    openSheet('mPick');
  }

  async function connect() {
    if (!S.carId) return autoPickCar();
    closeSheet('mSettings');
    $('hSub').textContent = '正在连接…';
    syncGuest();
    const r = await authed(t => Deepal.carDetail(t, S.carId));
    if (!S.token) return;                       // authed 已判定需要重新登录
    if (!ok(r) || !r.data) {
      // 不是网络问题、也不是登录失效, 却连不上这辆车: 多半是这辆车已经不在账号下了(被解绑)。
      // 这时重新查一次车辆列表, 再决定是提示"没有车"还是让用户换一辆
      if (!r.netFail && r.code !== 40005 && r.code !== 4003) {
        const c = await Deepal.cars(S.token);
        if (ok(c) && Array.isArray(c.data) && !c.data.some(x => x && x.carId === S.carId && x.belong === 'mine')) {
          S.carId = ''; localStorage.removeItem('dl:carId'); S.car = null;
          $('hTitle').textContent = '车辆账本';
          return autoPickCar();
        }
      }
      // 凭证还有效但连不上这辆车: 留在当前页, 副标题说明原因
      $('hSub').textContent = '连接失败，点右上角刷新重试';
      syncGuest();
      return tokenError(r);
    }
    S.car = r.data;
    // 按官方数据判断能源类型: 车辆详情里有一个功能配置对象(官方 App 存成 funcodeMap),
    // 键是 "#功能码", 其中 "#oil"=1 表示这辆车有油箱(增程/插混), "#hydrogen"=1 是氢能; 都没有就是纯电。
    // 不用车型名判断: 配置名怎么起是厂家的事, 官方自己的功能码才是权威。
    // 这个判断决定油费行、对比油耗是否必填(纯电车没有本车实际油耗)。
    // 功能码对象缺失(老版本字段没下发)时退回按配置名猜, 并记住这次降级(见 deepal.js)。
    const model = [S.car.seriesName, S.car.confName].filter(Boolean).join(' ');
    // 功能码在云端响应里是一段 JSON 字符串(官方 App 拿到后自己再 parse 一次), 这里也一样;
    // 万一哪天云端直接给对象, 也能用。内容是嵌套对象(按功能分组), #oil 等功能码可能埋在任意一层 —
    // 官方 App(CarConfigManager)是把所有层级拍平成一张 funcodeMap 再查, 这里同样拍平。
    let fun = null;
    try {
      const raw = S.car.json;
      const top = typeof raw === 'string' ? JSON.parse(raw) : (raw && typeof raw === 'object' ? raw : null);
      if (top && typeof top === 'object' && !Array.isArray(top)) {
        fun = {};
        const walk = o => {
          for (const [k, v] of Object.entries(o)) {
            if (v && typeof v === 'object' && !Array.isArray(v)) walk(v);
            else if (!(k in fun)) fun[k] = v;   // 同名键以先出现为准(实测各层没有重名)
          }
        };
        walk(top);
      }
    } catch (e) { fun = null; }   // 字符串坏了等价于没下发: 走降级
    if (fun) {
      S.isEREV = fun['#oil'] == 1 || fun['#hydrogen'] == 1;
      S.energySrc = 'code';
    } else {
      S.isEREV = /增程|混动/.test(model);
      S.energySrc = 'name';
    }
    $('hTitle').textContent = S.car.carName || '车辆账本';
    // 副标题: 车系 + 具体配置名(都来自深蓝账号里的车辆信息), model 已在上面算过
    $('hSub').textContent = `${model} ${S.car.plateNumber || ''}`.trim() || '已连接';
    renderAccount();
    poll();
    startTimer();
    // 连接上之后同步云端行驶记录。本机还没有云端数据时同步 12 个月(云端保存约 12 个月历史), 否则只更新最近 3 个月
    syncHistory(loadCloud('days', null) ? 3 : 12);
  }

  // ---------- 下拉刷新(行程页 / 充电页) ----------
  // 页面已经滚到最顶时继续往下拉: 内容跟着手指下移(最多 PULL_MAX), 提示"松开刷新";
  // 松手时下拉超过 PULL_GO 就刷新, 否则弹回。页面没滚到顶、或手指是横向滑动(例如在图表上拖动)时不动, 正常交给页面滚动。
  // 手指拉动的距离乘以 0.6 作为内容下移量; 手指拉过约 75px(PULL_GO / 0.6)松手即刷新
  const PULL_MAX = 96, PULL_GO = 44;
  function bindPull(page, onPull) {
    const track = page.querySelector('.pulldown'), hint = page.querySelector('.pull-hint');
    let y0 = 0, x0 = 0, pulling = false, armed = false;
    const set = v => { track.style.transform = `translateY(${v}px)`; hint.textContent = v >= PULL_GO ? '松开刷新' : '下拉刷新'; };
    const reset = () => { track.style.transform = ''; hint.textContent = ''; };
    page.addEventListener('touchstart', e => {
      armed = pulling = false;
      if (e.touches.length !== 1) return;
      y0 = e.touches[0].clientY; x0 = e.touches[0].clientX;
      armed = window.scrollY <= 0 && !e.target.closest('.chart');
    }, { passive: true });
    page.addEventListener('touchmove', e => {
      if (!armed) return;
      const dy = e.touches[0].clientY - y0;
      // 横向为主的手势、或向上滑动: 交给页面自己的滚动
      if (!pulling && (Math.abs(e.touches[0].clientX - x0) > 40 || dy < 0)) { armed = false; return; }
      if (!pulling && dy < 8) return;
      pulling = true;
      e.preventDefault();
      set(Math.min(PULL_MAX, dy * 0.6));
    }, { passive: false });
    const end = e => {
      if (!pulling) return;
      pulling = armed = false;
      const go = e.type === 'touchend' && parseFloat(track.style.transform.slice(11)) >= PULL_GO;
      track.style.transition = 'transform .22s ease';
      track.style.transform = '';
      setTimeout(() => { track.style.transition = ''; }, 240);
      if (go) { hint.textContent = '正在更新…'; onPull(); } else hint.textContent = '';
    };
    page.addEventListener('touchend', end);
    page.addEventListener('touchcancel', end);
  }

  // ---------- 期间选择(行程页 / 充电页共用) ----------
  // 每一页各自记着"看哪一段时间": 按月(unit=month, y+m)或按年(unit=year, y)。
  // 月份选择器是两个页面共用的一个弹层, 所以要记下它是为哪一页打开的(pickerFor), 以及弹层里选中的年份(pickY)
  const period = {
    trips: { unit: 'month', y: 0, m: 0 }, charge: { unit: 'month', y: 0, m: 0 },
    pickerFor: '', pickY: 0,
  };
  function periodInit() {
    const now = new Date();
    for (const k of ['trips', 'charge']) { period[k].y = now.getFullYear(); period[k].m = now.getMonth() + 1; }
    renderPeriodBar('trips'); renderPeriodBar('charge');
  }
  // 这段时间的显示名称: "2026年12月" / "2026年"
  const periodLabel = p => p.unit === 'year' ? `${p.y}年` : `${p.y}年${p.m}月`;
  // 当前年月, 写成 202612 这样的数字, 方便比较先后
  const nowYm = () => { const n = new Date(); return n.getFullYear() * 100 + n.getMonth() + 1; };
  // 往前 / 往后翻一段(按月时一次一个月, 按年时一次一年)
  function periodShift(p, dir) {
    if (p.unit === 'year') p.y += dir;
    else { p.m += dir; if (p.m < 1) { p.m = 12; p.y--; } if (p.m > 12) { p.m = 1; p.y++; } }
  }
  // 不能翻到未来, 也不能翻到最早有记录的年份之前
  function canShift(p, dir) {
    if (dir > 0) return p.unit === 'year' ? p.y < Math.floor(nowYm() / 100) : p.y * 100 + p.m < nowYm();
    // 最早只让翻到有记录的年份。本机还没有任何记录时(刚安装、还没同步), 只要不晚于今年就可以往前翻
    const years = historyYears();
    return p.y > (years.length ? years[0] : Math.floor(nowYm() / 100));
  }
  // 两页的期间选择条上各元素的 id(页面上是 t… / c… 小写开头, 所以不靠首字母拼)
  const PER_ID = {
    trips: { label: 'tPerLabel', prev: 'tPrev', next: 'tNext', pick: 'tPerPick', seg: 'tPerSeg' },
    charge: { label: 'cPerLabel', prev: 'cPrev', next: 'cNext', pick: 'cPerPick', seg: 'cPerSeg' },
  };
  function renderPeriodBar(k) {
    const p = period[k], id = PER_ID[k];
    $(id.label).textContent = periodLabel(p);
    $(id.prev).disabled = !canShift(p, -1);
    $(id.next).disabled = !canShift(p, 1);
    document.querySelectorAll(`#${id.seg} [data-unit]`).forEach(b => {
      const on = b.dataset.unit === p.unit;
      b.classList.toggle('on', on); b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    // 选中块(样式里画的那一块)按当前是月还是年滑到对应的一侧
    $(id.seg).dataset.on = p.unit;
  }
  // 换一段时间后: 更新选择条, 把这段时间需要的数据从云端补下来, 再重画页面
  function periodSet(k, p) {
    Object.assign(period[k], p);
    renderPeriodBar(k);
    ensureHistory(k);
    renderLedger();
  }
  function bindPeriod(k) {
    const id = PER_ID[k];
    $(id.seg).addEventListener('click', e => {
      const b = e.target.closest('[data-unit]');
      if (!b || b.dataset.unit === period[k].unit) return;
      periodSet(k, { unit: b.dataset.unit });
    });
    $(id.prev).addEventListener('click', () => { if (canShift(period[k], -1)) { periodShift(period[k], -1); periodSet(k, {}); } });
    $(id.next).addEventListener('click', () => { if (canShift(period[k], 1)) { periodShift(period[k], 1); periodSet(k, {}); } });
    $(id.pick).addEventListener('click', () => openPeriodPicker(k));
  }

  // 月份选择器(弹层): 上面一排年份, 下面 12 个月, 每个月写着这个月跑了多少公里 / 充了多少电。
  // 年份是云端有记录的年份; 按年查看时只选年份。
  function openPeriodPicker(k) {
    period.pickerFor = k; period.pickY = period[k].y;
    $('periodTitle').textContent = period[k].unit === 'year' ? '选择年份' : '选择月份';
    renderPicker();
    openSheet('mPeriod');
    // 这一年还没取过行驶记录的话先取下来, 月份格子里的里程才会显示出来
    preloadYear(k, period.pickY);
  }
  function renderPicker() {
    const k = period.pickerFor, p = period[k], y = period.pickY;
    let yrs = historyYears();
    if (!yrs.includes(y)) yrs.push(y);
    yrs.sort();
    $('pickYears').innerHTML = yrs.map(v => `<button type="button" role="tab" data-y="${v}" aria-selected="${v === y}" class="${v === y ? 'on' : ''}">${v}</button>`).join('');
    // 选中的年份滚动到这一排的中间
    const yr = $('pickYears'), on = yr.querySelector('.on');
    if (on) yr.scrollLeft = on.offsetLeft - yr.clientWidth / 2 + on.offsetWidth / 2;
    if (p.unit === 'year') { $('pickMonths').innerHTML = ''; return; }
    $('pickMonths').innerHTML = Array.from({ length: 12 }, (_, i) => i + 1).map(m => {
      const future = y * 100 + m > nowYm(), cur = p.y === y && p.m === m;
      return `<button type="button" role="option" data-m="${m}" aria-selected="${cur}"${future ? ' disabled' : ''} class="${future || !monthHasData(k, y, m) ? 'none' : ''}${cur ? ' cur' : ''}">`
        + `${m}月<small>${future ? '尚未到' : monthHint(k, y, m)}</small></button>`;
    }).join('');
  }
  function bindPeriodPicker() {
    $('pickYears').addEventListener('click', e => {
      const b = e.target.closest('[data-y]');
      if (!b) return;
      const k = period.pickerFor;
      period.pickY = +b.dataset.y;
      if (period[k].unit === 'year') { closeSheet('mPeriod'); periodSet(k, { y: period.pickY }); return; }
      renderPicker();
      preloadYear(k, period.pickY);
    });
    $('pickMonths').addEventListener('click', e => {
      const b = e.target.closest('[data-m]');
      if (!b || b.disabled) return;
      const k = period.pickerFor, y = period.pickY, m = +b.dataset.m;
      closeSheet('mPeriod');
      periodSet(k, { y, m });
    });
  }

  // ---------- 云端历史同步 ----------
  // 行程明细和每日里程深蓝云端都有保存(约 12 个月), 登录后拉下来存到本机, 行程页和数据页才有历史数据。
  // 本机存储按 carId 分区: dl:<carId>:days  = {YYYYMMDD: 每日汇总}; dl:<carId>:trips = 云端行程明细数组
  let syncing = null;
  function loadCloud(key, fallback) {
    const v = S.carId ? Store.load(S.carId, key, null) : null;
    // 没有车(carId 为空)或存坏了的数据, 一律返回备用值, 并且类型要与备用值一致(否则调用方的 .map / Object.keys 会出错)
    if (v == null || typeof v !== typeof fallback || (Array.isArray(fallback) && !Array.isArray(v))) return fallback;
    return v;
  }
  const ymd = ts => { const d = new Date(ts * 1000); return d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0'); };

  // 本机已经向云端取过"每日汇总"的月份(YYYYMM)。翻到没取过的月份时才需要请求
  const dayMonths = () => loadCloud('dayMonths', []);
  function addDayMonths(mks) {
    const have = new Set(dayMonths());
    let added = false;
    for (const mk of mks) if (!have.has(mk)) { have.add(mk); added = true; }
    if (added) Store.save(S.carId, 'dayMonths', [...have].sort());
  }
  // 同步相关的请求都会改写本机的"每日汇总"和"行程明细"。排成一队依次执行, 后一个总是从前一个的结果上继续, 不会互相覆盖
  let histLock = Promise.resolve();
  const histQueue = fn => { const r = histLock.then(fn, fn); histLock = r.catch(() => {}); return r; };

  // 本机每日汇总里"有行驶但没有行程明细"的日子(之前同步中断, 或还没同步过明细)
  function missingTrips() {
    const days = loadCloud('days', {});
    const have = new Set(loadCloud('trips', []).map(t => t.d));
    return Object.keys(days).filter(d => days[d] && days[d].km > 0 && !have.has(d));
  }
  // 当前还差多少天的明细没拉到(0 = 明细完整)
  let syncPending = 0;

  // 取若干个月的每日汇总。取到数据的月份和云端明确表示没有数据的月份都记入 dayMonths, 以后不再重复请求;
  // 断网时停下, 剩下的月份不记, 下次接着取。返回取到数据的月份数
  async function fetchDayMonths(months) {
    const days = loadCloud('days', {});
    const done = [];
    let got = 0;
    for (const month of months) {
      // 凭证可能刚好过期, 走 authed() 让它自动续期后重试
      const r = await authed(t => Deepal.monthDays(t, S.carId, month));
      if (!S.token) break;                                 // 已判定需要重新登录
      if (!r.ok) { if (r.netFail) break; done.push(month); continue; }
      got++; done.push(month);
      for (const [day, v] of Object.entries(r.days)) days[day] = v;
    }
    Store.save(S.carId, 'days', days);
    addDayMonths(done);
    if (got && S.active === 'data') renderData();
    return got;
  }
  // 取若干天的行程明细, 按日期从近到远: 中途断网时, 最近的行程已经先到手。
  // 因为断网而没取到的日子留在"未完成"里, 下次接着取; 其他原因取不到的不再重试
  async function fetchTripDays(queue) {
    const left = new Set(queue);
    const order = [...left].sort().reverse();
    // 列表只从本机读一次, 之后一直在同一个数组上追加; 中途和结束时保存的都必须是这个数组。
    // (如果每轮重新读一次, 没保存的那些追加就会在下一轮读的时候丢掉)
    const trips = loadCloud('trips', []);
    for (let i = 0; i < order.length; i++) {
      const day = order[i];
      const r = await authed(t => Deepal.dayTrips(t, S.carId, day));
      if (!S.token) break;
      left.delete(day);
      if (!r.ok) { if (r.netFail) { left.add(day); break; } continue; }
      for (let j = trips.length - 1; j >= 0; j--) if (trips[j].d === day) trips.splice(j, 1);
      for (const t of r.trips) { t.d = day; trips.push(t); }
      trips.sort((a, b) => a.start - b.start);
      Store.save(S.carId, 'trips', trips);
      if (S.active === 'trips') renderTrips();
    }
    syncPending = left.size;
  }

  // 同步最近 N 个月的每日汇总, 以及其中有行驶的日子的行程明细, 再同步充电记录。
  // 可以断点续传: 每轮先从本机已有的每日汇总里找出"有里程但没有明细"的日子一起补, 全部补齐才算同步完成。
  // force 为 true 时不看"多久之前同步过", 一定向云端要一次(顶栏刷新按钮和下拉刷新用它)
  async function syncHistory(months = 3, force = false) {
    if (!S.token || !S.carId) return false;
    if (syncing) return syncing;
    const last = +(localStorage.getItem(`dl:${S.carId}:synced`) || 0);
    if (!force && loadCloud('days', null) && !missingTrips() && loadCloud('charges', null) && Date.now() / 1000 - last < AUTO_SYNC) {
      // 这个版本之前同步的月份没有登记过: 按本机已有的每日汇总补登记, 这样翻到这些月份时不会重复请求
      addDayMonths(Object.keys(loadCloud('days', {})).map(d => d.slice(0, 6)));
      return true;
    }
    syncing = histQueue(async () => {
      const now = new Date(), want = [];
      for (let i = 0; i < months; i++) {
        const d0 = new Date(now.getFullYear(), now.getMonth() - i, 1);
        want.push(d0.getFullYear() + String(d0.getMonth() + 1).padStart(2, '0'));
      }
      const got = await fetchDayMonths(want);
      // 当天有行驶、且(以前没拉过明细, 或者是当月可能变化的日子)就要拉明细
      // (每日汇总里没有可靠的行程数字段, 以里程大于 0 判断当天有没有开车)
      const thisMonth = ymd(Date.now() / 1000).slice(0, 6);
      const days = loadCloud('days', {});
      const have = new Set(loadCloud('trips', []).map(t => t.d));
      await fetchTripDays(Object.keys(days).filter(d => days[d] && days[d].km > 0 && (!have.has(d) || d.slice(0, 6) === thisMonth)));
      // 充电记录分两部分, 都是深蓝云端的充电报告(与官方 App"充电统计"页面的数据相同):
      // 1) 按年保存的记录: 每月汇总 + 每天的充电量。云端保存了全部历史, 先问有哪些年份, 再逐年取(每年一次请求)
      const vin = S.car && S.car.vin;
      const yrs = await authed(t => Deepal.chargeYears(t, S.carId, vin));
      if (yrs && yrs.ok && yrs.years.length) {
        const byYear = { ...(loadCloud('chargeYears', {}) || {}) };
        let changed = false;
        for (const y of yrs.years) {
          // 往年不会再变, 已经取过的不再重复请求; 今年和上一年每次都更新
          if (byYear[y] && +y < new Date().getFullYear() - 1) continue;
          const r = await authed(t => Deepal.chargeYear(t, S.carId, y, vin));
          if (!S.token) break;
          if (r && r.ok) { byYear[y] = r; changed = true; }
          else if (r && r.netFail) break;      // 断网: 下次接着取
        }
        if (changed) Store.save(S.carId, 'chargeYears', byYear);
      }
      // 2) 最近一个月的逐次明细(有每次充电的起止时间), 每次同步都拉一遍, 与本机已有的按"开始时间"合并
      const chg = await authed(t => Deepal.chargeMonth(t, S.carId));
      if (chg && chg.ok && chg.list.length) {
        const map = new Map(loadCloud('charges', []).map(c => [c.start, c]));
        for (const c of chg.list) map.set(c.start, c);
        Store.save(S.carId, 'charges', [...map.values()].sort((a, b) => a.start - b.start));
        // 充电记录更新后, 之前采到的样本可能正好能对上其中一次充电
        estimateCapacity(loadSamples());
      }
      // 明细全部补齐才记为"已同步"; 否则保留旧时间, 下次连接时接着补
      if (got > 0 && !syncPending) localStorage.setItem(`dl:${S.carId}:synced`, String(Math.floor(Date.now() / 1000)));
      // 同步过程中以及完成后, 用户正停在行程页或充电页的话刷新显示
      if (S.active === 'trips' || S.active === 'charge') renderLedger();
      if (S.active === 'data') renderData();
      return got > 0;
    }).finally(() => { syncing = null; if (S.active === 'trips' || S.active === 'charge') renderLedger(); });
    return syncing;
  }

  // 云端有记录的年份: 充电报告直接给年份列表; 行驶记录没有这个接口, 用本机已同步到的最早有里程的月份推断
  function historyYears() {
    const ys = new Set(Object.keys(loadCloud('chargeYears', {}) || {}).map(Number).filter(y => y > 1990));
    const days = loadCloud('days', {});
    const first = Object.keys(days).filter(d => days[d] && days[d].km > 0).sort()[0];
    if (first) for (let y = +first.slice(0, 4); y <= new Date().getFullYear(); y++) ys.add(y);
    return [...ys].sort();
  }
  // 某年某月有没有记录: 行驶看每日汇总的里程, 充电看按年的记录和逐次明细
  const mkOf = (y, m) => `${y}${p2(m)}`;
  function monthHasData(k, y, m) {
    const mk = mkOf(y, m);
    if (k === 'trips') {
      const days = loadCloud('days', {});
      return Object.keys(days).some(d => d.slice(0, 6) === mk && days[d] && days[d].km > 0);
    }
    return !!chargeMonths()[mk] || loadCloud('charges', []).some(c => ymd(c.start).slice(0, 6) === mk);
  }
  // 月份选择器里每个月下面的小字
  function monthHint(k, y, m) {
    const mk = mkOf(y, m);
    if (k === 'trips') {
      // 还没向云端取过这个月: 不能说"无记录"
      if (!dayMonths().includes(mk)) return '未同步';
      const days = loadCloud('days', {});
      return `${fmt(sum(Object.keys(days).filter(d => d.slice(0, 6) === mk), d => days[d].km), 1)} km`;
    }
    const o = chargeMonths()[mk];
    return `${fmt(o ? o.kwh : sum(loadCloud('charges', []).filter(c => ymd(c.start).slice(0, 6) === mk), c => c.kwh), 1)} kWh`;
  }
  // 用户翻到某段时间: 如果这段时间的每日汇总或行程明细还没取过, 就补下来
  // (云端保存约 12 个月的行驶记录, 更早的取不到。充电记录按年取, 连接时已经一次取全, 不需要补)
  // 请求本身可以和 syncHistory 同时进行, 但"读写本机的每日汇总和行程明细"必须排队:
  // 两条流程各自读一份列表、各自保存, 后保存的会把另一条刚存进去的结果覆盖掉
  async function ensureHistory(k) {
    if (!S.token || !S.carId || k !== 'trips') return false;
    const p = period[k];
    const cur = nowYm();
    const months = p.unit === 'year' ? Array.from({ length: 12 }, (_, i) => mkOf(p.y, i + 1)) : [mkOf(p.y, p.m)];
    // 所选期间里, 已经过了的时间(未来的月份云端没有数据)
    const live = months.filter(mk => +mk <= cur);
    // 需要补的两种情况: (1) 这段时间的每日汇总还没取过; (2) 每日汇总有了, 但有行驶的日子还缺行程明细
    // (后者常见于一年前的月份: 常规同步只拉最近几个月的明细)
    const needDays = live.some(mk => !dayMonths().includes(mk));
    const days = loadCloud('days', {});
    const have = new Set(loadCloud('trips', []).map(t => t.d));
    const lacking = Object.keys(days).filter(d => live.includes(d.slice(0, 6)) && days[d] && days[d].km > 0 && !have.has(d));
    if (!needDays && !lacking.length) return false;
    return histQueue(async () => {
      // 排在前面的流程可能已经把一部分取下来了
      const missing = live.filter(mk => !dayMonths().includes(mk));
      const got = missing.length ? await fetchDayMonths(missing) : 0;
      // 有行驶但还没有行程明细的日子。当月的由常规同步负责(当天的汇总要过后才生成, 这里不反复请求)
      const thisMonth = ymd(Date.now() / 1000).slice(0, 6);
      const daysNow = loadCloud('days', {});
      const haveNow = new Set(loadCloud('trips', []).map(t => t.d));
      await fetchTripDays(Object.keys(daysNow).filter(d => live.includes(d.slice(0, 6)) && daysNow[d] && daysNow[d].km > 0 && !haveNow.has(d) && d.slice(0, 6) !== thisMonth));
      if (S.active === 'trips') renderLedger();
      return got > 0;
    });
  }
  // 打开月份选择器时, 把这一年的行驶记录先取下来, 月份格子里的里程才会显示出来
  async function preloadYear(k, y) {
    if (!S.token || !S.carId || k !== 'trips') return;
    const cur = nowYm();
    if (!Array.from({ length: 12 }, (_, i) => mkOf(y, i + 1)).some(mk => +mk <= cur && !dayMonths().includes(mk))) return;
    await histQueue(async () => {
      const missing = Array.from({ length: 12 }, (_, i) => mkOf(y, i + 1)).filter(mk => +mk <= cur && !dayMonths().includes(mk));
      if (missing.length) await fetchDayMonths(missing);
    });
    // 用户还开着同一页的同一个年份时, 刷新月份格子
    if ($('mPeriod').classList.contains('show') && period.pickerFor === k && period.pickY === y) renderPicker();
  }

  // ---------- 刷新 ----------
  // 自动同步的间隔(秒)。回到前台、切到行程/充电页、页面停在前台时, 距上次同步超过这么久就自动同步一次;
  // 顶栏的刷新按钮和下拉刷新不受间隔限制, 随时可以向云端要最新数据
  const AUTO_SYNC = 300;
  function autoSync() {
    if (!S.token || !S.carId || syncing) return;
    const last = +(localStorage.getItem(`dl:${S.carId}:synced`) || 0);
    if (Date.now() / 1000 - last < AUTO_SYNC) return;
    syncHistory(3);
  }
  let refreshing = null;
  function refreshNow() {
    if (!S.token) { toast('请先登录'); return refreshing; }
    // 已登录但还没选车(账号下有多辆车, 选车面板被返回键关掉了): 重新拉车辆列表再选
    if (!S.carId) { autoPickCar(); return refreshing; }
    if (refreshing) return refreshing;
    const ind = $('refreshing');
    ind.textContent = '正在更新…'; ind.classList.add('show');
    $('btnRefresh').classList.add('spin');
    refreshing = (async () => {
      const okSync = await syncHistory(3, true);
      if (S.token) { await ensureHistory(S.active); await poll(); }
      ind.textContent = S.token && okSync ? '已更新' : '没能更新，请检查网络';
      await new Promise(r => setTimeout(r, 800));
    })().catch(() => { ind.textContent = '没能更新，请检查网络'; }).finally(() => {
      refreshing = null;
      ind.classList.remove('show');
      $('btnRefresh').classList.remove('spin');
      // 下拉刷新时, 页面顶部的"正在更新…"也要清掉(否则回到页面顶端会看到一句过时的提示)
      document.querySelectorAll('.pull-hint').forEach(h => { h.textContent = ''; });
    });
    return refreshing;
  }
  function tokenError(r) {
    const c = r && r.code;
    const msg = (c === 40005 || c === 4003) ? 'token 已失效，请重新获取' : ((r && r.msg) || `连接失败 (code ${c})`);
    $('fTokenErr').textContent = msg;
    return msg;
  }

  function buildTabbar() {
    const I = {
      home: '<path d="M3 12 5.5 6.5A2 2 0 0 1 7.3 5.5h9.4a2 2 0 0 1 1.8 1L21 12v5a1 1 0 0 1-1 1h-2a1 1 0 0 1-1-1v-1H7v1a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z"/><path d="M5 11h14M7.5 14.5h.01M16.5 14.5h.01"/>',
      trips: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
      charge: '<path d="M13 3 5 13.5h6L11 21l8-10.5h-6z"/>',
      batt: '<rect x="3" y="8" width="15" height="9" rx="2"/><path d="M21 11v3M7 8v9M11 8v9"/>',
      data: '<path d="M5 20V12M12 20V5M19 20v-6"/>',
      me: '<circle cx="12" cy="8" r="4"/><path d="M4.5 20a7.5 7.5 0 0 1 15 0"/>',
    };
    const L = { home: '车况', trips: '行程', charge: '充电', batt: '电池', data: '数据', me: '我的' };
    $('tabbar').innerHTML = Object.keys(L).map(k =>
      `<button data-tab="${k}" aria-label="${L[k]}"><svg viewBox="0 0 24 24" aria-hidden="true">${I[k]}</svg><span>${L[k]}</span></button>`).join('');
  }

  let tabTimer = 0;
  function switchTab(k) {
    S.active = k;
    document.querySelectorAll('#tabbar button').forEach(b => b.classList.toggle('on', b.dataset.tab === k));
    // 先把新页面的内容画好再显示, 免得先出现一帧空的再被填上
    if (k === 'trips' || k === 'charge') { renderLedger(); ensureHistory(k); autoSync(); }
    if (k === 'batt') { renderBatt(S.lastRaw); renderHealth(); }
    if (k === 'data') renderData();
    if (k === 'me') renderAccount();
    const pages = document.querySelectorAll('.page');
    const prev = [...pages].find(p => p.classList.contains('active'));
    const next = $('pg-' + k);
    clearTimeout(tabTimer);
    pages.forEach(p => p.classList.remove('leaving'));
    pages.forEach(p => p.classList.toggle('active', p.id === 'pg-' + k));
    // 旧页面叠在新页面上面淡出(样式里的 .leaving), 淡完再撤掉。两张都在, 中间不会露出背景色
    if (prev && prev !== next) {
      prev.classList.add('leaving');
      tabTimer = setTimeout(() => prev.classList.remove('leaving'), 260);
    }
    // "我的"页只显示登录入口, 不自动弹出登录面板: 没登录的人可以先看看页面、挑主题
  }

  // ---------- 事件 ----------
  function bindBase() {
    bindPeriod('trips'); bindPeriod('charge'); bindPeriodPicker();
    bindPull($('pg-trips'), refreshNow); bindPull($('pg-charge'), refreshNow);
    $('tabbar').addEventListener('click', e => {
      const b = e.target.closest('[data-tab]');
      if (b) switchTab(b.dataset.tab);
    });
    $('btnRefresh').addEventListener('click', refreshNow);
    // 右上角的人形按钮和"我的"页签是同一件事
    $('btnSettings').addEventListener('click', () => switchTab('me'));
    $('btnMeLogin').addEventListener('click', openLogin);
    $('btnForget').addEventListener('click', forget);
    // 切换账号: 回到登录表单(不清除本机数据, 只是换个账号登录)
    $('btnRelogin').addEventListener('click', openLogin);
    $('pickList').addEventListener('click', e => {
      const b = e.target.closest('[data-car]');
      if (!b) return;
      closeSheet('mPick');
      S.carId = b.dataset.car;
      localStorage.setItem('dl:carId', S.carId);
      connect();
    });
    $('btnSave').addEventListener('click', saveSettings);
    // 登录表单
    $('btnSendSms').addEventListener('click', sendLoginCode);
    $('btnLogin').addEventListener('click', doLogin);
    $('btnShowToken').addEventListener('click', () => { $('tokenBox').hidden = !$('tokenBox').hidden; });
    ['fMobile', 'fSmsCode'].forEach(id => {
      $(id).addEventListener('input', () => { $('fMobileErr').textContent = ''; $('fSmsErr').textContent = ''; syncLoginBtn(); });
    });
    $('fSmsCode').addEventListener('keydown', e => { if (e.key === 'Enter' && !$('btnLogin').disabled) doLogin(); });
    $('fToken').addEventListener('input', () => { $('fTokenErr').textContent = ''; });
    $('fToken').addEventListener('keydown', e => { if (e.key === 'Enter') $('btnSave').click(); });
    $('btnEditTariff2').addEventListener('click', () => { renderTariffEdit(); openSheet('mTariff'); });
    initAbout();
    // 电池容量: 用户填写, 合理范围 1–300 kWh
    $('btnEditCap').addEventListener('click', () => {
      $('fCap').value = S.settings.capacityManual > 0 ? S.settings.capacityManual : '';
      $('fCapErr').textContent = '';
      openSheet('mCap');
    });
    $('btnCapSave').addEventListener('click', () => {
      const v = parseFloat($('fCap').value);
      if (!(v >= 1 && v <= 300)) { $('fCapErr').textContent = '请填写 1–300 之间的容量（kWh）'; return; }
      saveCapacity(v);
      closeSheet('mCap');
      toast(`电池容量已设为 ${fmt(v, 1)} kWh`);
    });
    $('btnCapClear').addEventListener('click', () => { saveCapacity(0); closeSheet('mCap'); toast('已清除电池容量'); });
    function saveCapacity(v) {
      S.settings.capacityManual = +v.toFixed(1);
      localStorage.setItem('dl:settings', JSON.stringify(S.settings));
      renderAccount();
      renderBatt(S.lastRaw);
      if (S.active === 'charge') renderCharges();      // 充电度数要用容量换算
    }
    $('btnTariffAdd').addEventListener('click', () => addTariffRow(0, 24, 0.58));
    $('btnTariffSave').addEventListener('click', saveTariff);
    // 油价与油电对比合用一个面板。油价填了才算油费和对比; 对比油耗留空时增程车用本车实际油耗, 纯电车没有实际油耗所以必须填。
    $('btnOilSave').addEventListener('click', () => {
      const rawOil = $('fOil').value.trim(), rawFuel = $('fCmp').value.trim();
      const price = parseFloat($('fOil').value), fuel = parseFloat($('fCmp').value);
      if (rawOil && !(price >= 0.01 && price <= 30)) { $('fOilErr').textContent = '请填写 0.01–30 之间的油价（元 / 升）'; return; }
      if (!S.isEREV && !rawFuel) { $('fCmpErr').textContent = '纯电车没有实际油耗，请填一个用来对比的油耗'; return; }
      if (rawFuel && !(fuel >= 1 && fuel <= 30)) { $('fCmpErr').textContent = '请填写 1–30 之间的油耗（升 / 100 公里）'; return; }
      S.settings.cmpFuel = rawFuel ? +fuel.toFixed(1) : 0;
      if (rawOil) saveOilPrice(price); else saveOilPrice(0);
      closeSheet('mOil');
      toast(rawOil ? `油价已设为 ${fmt(price, 2)} 元 / 升` : '已保存');
    });
    $('btnOilClear').addEventListener('click', () => { saveOilPrice(0); closeSheet('mOil'); toast('已停止计算油费'); });

    function saveOilPrice(v) {
      S.settings.oilPrice = +v.toFixed(2);
      localStorage.setItem('dl:settings', JSON.stringify(S.settings));
      if (S.active === 'trips') renderTrips();
    }

    // 弹层: 点遮罩或关闭按钮收起
    document.querySelectorAll('.mask').forEach(m => {
      m.addEventListener('click', e => { if (e.target === m) dismiss(m.id); });
      m.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', () => dismiss(m.id)));
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) stopTimer();
      else if (S.token) { poll(); startTimer(); autoSync(); }
    });
    setInterval(autoSync, 60000);
  }

  // 返回(系统返回键 / 返回手势): 一层一层往回退, 退到头了才让 App 退到后台。
  // 原生层调用这里, 返回 true 表示页面已经处理, false 表示页面已经退到最上层。
  //   1. 有弹层打开: 关掉最上面那个
  //   2. 不在车况页: 回到车况页
  //   3. 已在车况页: 交给系统(退到后台)
  window.__back = () => {
    // 正在播放关闭动画的面板不算打开着: 这时再按返回应当继续退到上一层, 而不是停在一个看不见的面板上
    const open = [...document.querySelectorAll('.mask.show')].filter(m => !m.classList.contains('closing'));
    if (open.length) {
      const m = open[open.length - 1];
      if (m.id === 'mConfirm') { const r = S.confirmRes; S.confirmRes = null; if (r) r(false); }
      closeSheet(m.id);
      // 选车面板没有关闭按钮: 这里当作"先不选"。凭证还在, 点右上角刷新会重新弹出选车面板
      if (m.id === 'mPick') $('hSub').textContent = '请选择车辆';
      return true;
    }
    if (S.active !== 'home') { switchTab('home'); return true; }
    return false;
  };

  function dismiss(id) {
    closeSheet(id);
    const r = S.confirmRes;
    if (id === 'mConfirm' && r) { S.confirmRes = null; r(false); }
  }
  function confirmBox(title, text, label) {
    $('confirmTitle').textContent = title;
    $('confirmText').textContent = text;
    $('btnConfirmOk').textContent = label || '确认';
    return new Promise(res => { S.confirmRes = res; openSheet('mConfirm'); });
  }

  // ---------- 关于 ----------
  const ABOUT = {
    repo: 'https://github.com/ZoeyTwo/carledger',
    issues: 'https://github.com/ZoeyTwo/carledger/issues',
    license: 'https://github.com/ZoeyTwo/carledger/blob/main/LICENSE',
    // 每个版本一段: [版本号, 日期, 更新内容]。最新一个版本显示在"关于"页面
    log: [
      ['2.7', '2026-12-31', ['油价和对比油耗合并到一个面板里, 卡片下只留一个入口',
        '纯电车: 行驶费用里不再重复显示合计, 对比油耗必须填写',
        '修复此前版本里行程页渲染时可能报错的问题']],
      ['2.6', '2026-12-31', ['充电页: 每一次充电的记录下方显示这次充电的电费(估算)',
        '行程页按年查看时也有行驶费用了; 按月、按年都新增"比全烧油省多少"的对比, 对比油耗可以修改',
        '电池页的单体电压分布图改为单一颜色']],
      ['2.5', '2026-12-31', ['行程页新增行驶费用(估算): 每趟行程显示费用, 所选月份有电费、油费合计和每公里均价', '油费按你填写的油价计算; 纯电车型只显示电费, 不会看到油价设置', '修复提示条不显示的问题(保存到相册等操作完成后的提示)', '保存到相册: 同一张收款码只保留一份, 不再产生副本']],
      ['2.4', '2026-12-31', ['切换页面和打开、关闭面板时更顺滑, 修掉了进入页面时闪一下的问题', '关于页面新增赞助入口(支付宝 / 微信), 完全自愿; 收款码可以保存到相册']],
      ['2.3', '2026-12-31', ['返回键和返回手势改为逐级返回: 先关面板, 再回车况页, 最后才退出']],
      ['2.2', '2026-12-31', ['新增"我的"页: 登录、账号与车辆、主题和关于都在这里', '未登录也能进入 App 预览各个页面、更换主题', '登录面板可以随时关闭']],
      ['2.1', '2026-12-31', ['新增"关于"页面', '新增六套主题：账页、石面、仪表、凭条、玻璃、金属', '修复未登录时登录面板后面的页面能被拖动的问题', '修复新系统上输入法弹出后登录面板被顶到状态栏底下的问题']],
    ],
  };
  // 原生桥接方法在测试环境里可能不存在(浏览器里跑页面时), 所以逐个判断
  const native = (name, ...args) => { try { const A = window.Android; return A && typeof A[name] === 'function' ? A[name](...args) : null; } catch (e) { return null; } };
  function initAbout() {
    const ver = native('appVersion') || '';
    const latest = ABOUT.log[0];
    if (ver) { $('aboutVersion').textContent = '版本 ' + ver; $('aboutVer').textContent = '版本 ' + ver; }
    $('aboutDate').textContent = latest[0] + ' · ' + latest[1];
    $('aboutLog').innerHTML = latest[2].map(t => `<li>${t}</li>`).join('');
    $('btnAbout').addEventListener('click', () => openSheet('mAbout'));
    $('btnAbout').addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openSheet('mAbout'); } });
    $('btnAboutStar').addEventListener('click', () => native('openUrl', ABOUT.repo));
    // 赞助: 点关于面板里的收款码, 全屏显示同一张图(方便用另一台手机扫, 或长按识别)
    const DONATE = {
      alipay: { img: 'donate_alipay.jpg', name: '支付宝', hint: '保存后，用支付宝的「扫一扫」打开相册里的这张图。' },
      wechat: { img: 'donate_wechat.jpg', name: '微信', hint: '保存后，在微信的「扫一扫」里打开相册，选中这张图。' },
    };
    // 收款码是在支付宝 / 微信之外显示的, 长按识别做不了: 所以做成"保存到相册", 再去对应的 App 里打开
    const donateWhich = () => (Object.keys(DONATE).find(k => DONATE[k].img === $('donateImg').getAttribute('src')) || '');
    // 原生层返回: 1 成功; 0 失败; -2 用户没给存储权限(Android 8.0 - 9);
    // -1 表示系统正在弹授权框, 结果等用户操作后由原生层调用 __saveResult 送回来
    const saveResult = r => {
      if (r === 1) toast('已保存到相册');
      else if (r === -2) toast('没有存储权限，图片没有保存');
      else if (r !== -1) toast('没能保存，请重试');
    };
    const saveDonate = () => {
      const k = donateWhich();
      if (!k) return;
      const r = native('saveDonate', k);
      if (typeof r !== 'number') { toast('这个版本不支持保存，请更新 App'); return; }
      saveResult(r);
    };
    window.__saveResult = saveResult;
    $('btnSaveDonate').addEventListener('click', saveDonate);
    // 长按图片也保存: 按住 500ms 内松手或移开手指(超过 10px)就不算长按
    let pressTimer = 0, pressX = 0, pressY = 0;
    const pressOff = () => { clearTimeout(pressTimer); pressTimer = 0; };
    const img = $('donateImg');
    img.addEventListener('touchstart', e => {
      pressOff();
      pressX = e.touches[0].clientX; pressY = e.touches[0].clientY;
      pressTimer = setTimeout(() => { pressTimer = 0; saveDonate(); }, 500);
    }, { passive: true });
    img.addEventListener('touchmove', e => {
      if (pressTimer && (Math.abs(e.touches[0].clientX - pressX) > 10 || Math.abs(e.touches[0].clientY - pressY) > 10)) pressOff();
    }, { passive: true });
    img.addEventListener('touchend', pressOff); img.addEventListener('touchcancel', pressOff);
    img.addEventListener('contextmenu', e => e.preventDefault());
    $('mAbout').querySelectorAll('[data-donate]').forEach(b => b.addEventListener('click', () => {
      const d = DONATE[b.dataset.donate]; if (!d) return;
      $('donateImg').src = d.img; $('donateImg').alt = d.name + '收款码';
      $('donateTitle').textContent = d.name + '赞助'; $('donateHint').textContent = d.hint;
      openSheet('mDonate');
    }));
    $('mAbout').querySelectorAll('[data-about]').forEach(el => {
      const go = () => {
        const k = el.dataset.about;
        if (k === 'share') native('share', '车辆账本：深蓝车主的行车与充电账本', ABOUT.repo);
        else native('openUrl', ABOUT[k]);
      };
      el.addEventListener('click', go);
      el.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } });
    });
  }

  // ---------- 设置 / 登录 ----------
  // 短信有每日发送上限, 所以发送按钮做倒计时, 并把上次发送时间记下来(重开页面也继续计时)
  const SMS_AGAIN = 60;
  let smsTimer = null, smsBusy = false;

  // 打开登录面板(短信登录 / 用令牌连接)。从"我的"页进入, 随时可以关掉回到预览
  function openSettings() {
    $('fToken').value = '';
    $('fTokenErr').textContent = ''; $('fMobileErr').textContent = ''; $('fSmsErr').textContent = '';
    $('tokenBox').hidden = true;
    $('fMobile').value = localStorage.getItem('dl:mobile') || '';
    syncLoginBtn();
    smsCountdown();
    openSheet('mSettings');
  }
  const openLogin = openSettings;

  // 设置页的账号信息。车辆信息全部来自深蓝账号的车辆详情接口, 不是写死的;
  // 手机号优先用账号里登记的(已带掩码的昵称不显示), 没有时用上次登录输入的号码
  function renderAccount() {
    const c = S.car;
    const mobile = (c && c.mobile) || localStorage.getItem('dl:mobile') || '';
    $('acctMobile').textContent = mobile ? maskMobile(mobile) : '--';
    $('acctCar').textContent = (c && c.carName) || '--';
    $('acctModel').textContent = (c && [c.seriesName, c.confName].filter(Boolean).join(' ')) || '--';
    $('acctPlate').textContent = (c && c.plateNumber) || '--';
    $('acctVin').textContent = (c && c.vin) || '--';
    syncGuest();
    const cap = capacityInUse();
    $('acctCap').textContent = cap > 0 ? `${fmt(cap, 1)} kWh` : '待测算';
    $('acctCap').title = capSource();
    $('capSource').textContent = capSource();
  }
  const maskMobile = m => String(m).replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');

  // 腾讯人机验证: 深蓝的发码接口强制要求它给出的凭证(ticket + randstr)。
  // 验证由用户本人完成; 通过后凭证一次性有效, 只用于紧随其后的那一次发码请求。
  let capIdPromise = null, captchaObj = null, captchaResolve = null;

  function loadTencentCaptcha() {
    if (window.TencentCaptcha) return Promise.resolve();
    return new Promise((res, rej) => {
      const el = document.createElement('script');
      el.src = 'https://turing.captcha.qcloud.com/TCaptcha.js';
      el.onload = () => res();
      el.onerror = () => rej(new Error('人机验证组件加载失败，请检查网络后重试'));
      document.body.appendChild(el);
    });
  }

  // 弹出人机验证, 结束后 resolve 为 {ret, ticket, randstr}; ret === 0 表示通过
  function runCaptcha() {
    return new Promise(async (resolve, reject) => {
      try {
        await loadTencentCaptcha();
        if (!capIdPromise) capIdPromise = Deepal.captchaId().then(r => { if (!r.ok) { capIdPromise = null; throw new Error(r.msg); } return r.id; });
        const id = await capIdPromise;
        if (captchaObj) { try { captchaObj.destroy(); } catch (e) { /* 忽略 */ } }
        captchaObj = new window.TencentCaptcha(id, res => {
          // 验证通过后先收起弹层, 再继续, 避免它盖住后面的提示
          try { captchaObj.destroy(); } catch (e) { /* 忽略 */ }
          captchaObj = null;
          resolve(res);
        }, {});
        captchaObj.show();
      } catch (e) {
        capIdPromise = null;
        reject(e);
      }
    });
  }

  // 手机号合法时才允许点"获取验证码"; 短信码也填好后才允许点"登录"
  function syncLoginBtn() {
    const mobile = $('fMobile').value.trim();
    const can = /^1\d{10}$/.test(mobile);
    $('btnSendSms').disabled = !can || smsBusy;
    $('btnLogin').disabled = !(can && /^\d{4,8}$/.test($('fSmsCode').value.trim()));
  }

  function smsCountdown() {
    clearInterval(smsTimer);
    smsTimer = setInterval(() => {
      const left = SMS_AGAIN - Math.floor(Date.now() / 1000) + (+localStorage.getItem('dl:smsAt') || 0);
      const b = $('btnSendSms');
      if (left > 0) {
        b.disabled = true;
        b.textContent = `${left} 秒后重发`;
      } else {
        clearInterval(smsTimer);
        b.textContent = '获取验证码';
        syncLoginBtn();
      }
    }, 500);
  }

  // 发送登录短信: 先让用户完成人机验证, 再用得到的凭证请求发码。
  // 发送登录短信(与深蓝官方 App 相同的接口)。人机验证必须由用户本人完成
  async function sendLoginCode() {
    const err = m => { $('fSmsErr').textContent = m; };
    $('fSmsErr').textContent = '';
    const mobile = $('fMobile').value.trim();
    const b = $('btnSendSms');
    smsBusy = true; b.disabled = true; b.textContent = '请完成验证…';
    let v;
    try {
      v = await runCaptcha();
    } catch (e) {
      smsBusy = false; b.textContent = '获取验证码'; syncLoginBtn();
      return err(e.message || '人机验证失败，请重试');
    }
    if (!v || v.ret !== 0 || !v.ticket) {           // 用户关闭了验证弹层或未通过: 不发码
      smsBusy = false; b.textContent = '获取验证码'; syncLoginBtn();
      return;
    }
    b.textContent = '正在发送…';
    const r = await Deepal.sendLoginSms(mobile, v.ticket, v.randstr);
    smsBusy = false;
    if (!r.ok) {
      b.textContent = '获取验证码'; syncLoginBtn();
      return err(r.msg || '发送失败');
    }
    localStorage.setItem('dl:smsAt', String(Math.floor(Date.now() / 1000)));
    localStorage.setItem('dl:mobile', mobile);
    smsCountdown();
    toast('验证码已发送，请查看短信');
    $('fSmsCode').focus();
  }

  async function doLogin() {
    const err = m => { $('fSmsErr').textContent = m; };
    $('fSmsErr').textContent = '';
    const mobile = $('fMobile').value.trim(), code = $('fSmsCode').value.trim();
    const b = $('btnLogin');
    b.disabled = true; b.textContent = '正在登录…';
    const r = await Deepal.login(mobile, code);
    b.textContent = '登录';
    if (!r.ok) {
      syncLoginBtn();
      return err((String(r.code) === '11011' ? '验证码已失效，请重新获取。' : '') + (r.msg || '登录失败'));
    }
    if (!Store.setSession(r.token, r.refreshToken, r.memberToken)) {
      // 凭证没存进本机: 这次能用, 但下次启动还要重新登录。如实告诉用户, 并留下记录
      syncLoginBtn();
      localStorage.removeItem('dl:needLogin');
      S.token = r.token;
      err('登录成功，但登录状态没能保存到本机，下次启动需要重新登录');
      return afterLogin();
    }
    localStorage.removeItem('dl:needLogin');   // 之前失效时留下的标记, 登录成功后要清掉
    S.token = r.token;
    await afterLogin();
  }

  // 登录或用令牌连接成功后的共同步骤: 取车辆列表
  async function afterLogin() {
    const err = m => { $('fSmsErr').textContent = m; $('fTokenErr').textContent = m; };
    const r = await Deepal.cars(S.token);
    // 接口出错(含断网)才是"连接失败"; 接口正常但没有车, 要如实告诉用户
    if (!ok(r) || !Array.isArray(r.data)) { syncLoginBtn(); return err(tokenError(r)); }
    // belong === 'mine' 是本人名下的车; 其他取值是别人共享给这个账号的车, 查不到行驶和充电报告
    const list = r.data.filter(c => c && c.belong === 'mine');
    if (!list.length) {
      syncLoginBtn();
      return err(r.data.length ? '这个账号下没有绑定车辆，只有别人共享的车。请用车主本人的手机号登录。' : '这个手机号还没有绑定车辆。请先在深蓝 App 里绑定车辆，或用车主本人的手机号登录。');
    }
    localStorage.setItem('dl:settings', JSON.stringify(S.settings));
    // 只有本人一辆车: 直接用。多辆: 让用户选
    if (list.length === 1) {
      S.carId = list[0].carId;
      localStorage.setItem('dl:carId', S.carId);
      return connect();
    }
    S.carId = '';
    localStorage.removeItem('dl:carId');
    pickCar(list);
  }

  async function saveSettings() {
    const t = $('fToken').value.trim();
    const err = m => { $('fTokenErr').textContent = m; };
    if (!t) return err('请粘贴 token');
    $('btnSave').disabled = true;
    S.token = t;
    await afterLogin();
    $('btnSave').disabled = false;
  }

  function forget() {
    confirmBox('清除本机数据', '删除本机保存的登录凭证、采样和设置。云端数据不受影响。', '清除').then(yes => {
      if (!yes) return;
      Object.keys(localStorage).filter(k => k.startsWith('dl:')).forEach(k => localStorage.removeItem(k));
      Store.clearSession();
      S.token = ''; S.carId = ''; S.car = null;
      S.settings = { capacityManual: 0, capacityMeasured: 0, measuredN: 0, tariff: Ledger.DEFAULT_TARIFF, oilPrice: 0, cmpFuel: 0 };
      stopTimer();
      $('hTitle').textContent = '车辆账本'; $('hSub').textContent = '未绑定车辆';
      renderAccount(); resetPages();
      switchTab('me');
      toast('已清除');
    });
  }

  // ---------- 定时采样 ----------
  function startTimer() { stopTimer(); S.timer = setInterval(poll, 60000); }
  function stopTimer() { clearInterval(S.timer); S.timer = null; }

  let polling = false;
  async function poll() {
    if (polling || !S.token || !S.carId) return;
    polling = true;
    const r = await authed(t => Deepal.carData(t, S.carId));
    polling = false;
    if (!ok(r) || !r.data) return;   // 错误提示已由 authed 处理
    const raw = r.data;
    // 车休眠后云端不再刷新, terminalTime 停在休眠前的时刻
    const t = Date.parse(String(raw.terminalTime || '').replace(' ', 'T') + '+08:00') / 1000;
    S.lastRaw = raw;
    S.dataTs = isFinite(t) ? t : Math.floor(Date.now() / 1000);
    const samples = Store.addSample(S.carId, raw, S.dataTs);
    // 刚充完一次电(或正在充电)时顺便测算电池容量
    estimateCapacity(samples);
    if (S.active === 'home') renderHome(raw);
  }

  // 电池页顶部的"电池健康"卡片: 深蓝云端对电池的体检结论(官方 App 电池管理页的同一份数据)。
  // 30 分钟内不重复请求
  let healthAt = 0, healthBusy = false;
  async function renderHealth(force) {
    const now = Date.now();
    if (healthBusy || !S.token || !S.carId || (!force && healthAt && now - healthAt < 1800000)) return;
    healthBusy = true;
    try {
      const r = await authed(t => Deepal.batteryStatus(t, S.carId));
      if (!S.token || !r) return;
      if (!r.ok) return;                       // 取不到时下次再试, 并保留上次显示的内容
      healthAt = now;
      $('hGrade').textContent = r.grade || '--';
      $('hGrade').className = 'chip ' + (r.grade === '优' ? 'ok' : r.grade === '差' ? 'bad' : '');
      // 没有数值的项目显示灰色短横(.missing), 与正常的数值区分开
      $('healthItems').innerHTML = r.items.map(it =>
        `<div class="kv"><span>${esc(it.name)}</span><b${it.value ? '' : ' class="missing"'}>${esc(it.value || '--')}</b></div>`).join('');
      $('hAdvice').textContent = r.advice || '';
    } finally { healthBusy = false; }
  }
  // 电池容量自动测算: 用"一次充电充入的电量 ÷ 这次充电前后电量百分比的增量"。
  // 只在 App 打开、车辆充电期间才有采样, 所以样本是逐步积累的; 算出过之后一直沿用, 有新样本时更新。
  // 用户在设置里填写了容量时不打扰(填写的值优先), 但测算照常进行并记录下来。
  let capacityBusy = false;
  function estimateCapacity(samples) {
    if (capacityBusy || !S.carId) return;
    capacityBusy = true;
    try {
      const r = Ledger.measureCapacity(samples || loadSamples(), loadCloud('charges', []));
      // 合理范围: 乘用车动力电池 10–150 kWh。超出说明样本对不上(例如采样期间有耗电、或电量读数不准), 不采用
      if (!r || !isFinite(r.kwh) || r.kwh < 10 || r.kwh > 150) return;
      const old = S.settings.capacityMeasured;
      S.settings.capacityMeasured = r.kwh; S.settings.measuredN = r.n;
      localStorage.setItem('dl:settings', JSON.stringify(S.settings));
      if (S.settings.capacityManual > 0) return;          // 用户填写的值优先, 不弹提示
      if (!old) toast(`已根据 ${r.n} 次充电记录测算出电池容量约 ${fmt(r.kwh, 1)} kWh`);
      else if (Math.abs(r.kwh - old) >= 1) toast(`电池容量测算值已更新为约 ${fmt(r.kwh, 1)} kWh`);
    } finally { capacityBusy = false; }
  }

  // ---------- 带凭证的请求: token 失效时自动用 refreshToken 续期一次 ----------
  // 深蓝表示 token 失效的返回码(实测): 车况接口 40005, 行驶报告接口 4003
  const TOKEN_DEAD = { 40005: 1, 4003: 1, '2': 1 };
  let renewing = null;

  // 续期成功时响应的字段名尚未实测(见 deepal.js renewToken 的说明), 这里对几种常见形状都做兼容
  function pickNewToken(d) {
    const x = d && d.data;
    if (!x) return null;
    if (typeof x === 'string' && x.length > 20) return { token: x, refreshToken: '' };
    return x.token ? { token: x.token, refreshToken: x.refreshToken || x.refresh_token || '' } : null;
  }

  async function authed(fn) {
    // 没有凭证(没登录)时安静返回, 不打断: 未登录的人可以自由预览各页面, 登录入口在"我的"页。
    // 只有"凭证失效"才需要引导用户重新登录(见下)
    if (!S.token) return { code: 40005 };
    const r = await fn(S.token);
    if (!r || !TOKEN_DEAD[r.code]) return r;   // 正常返回(包括非凭证类的错误)
    // 到这里说明 token 已失效。续期靠的是会员凭证(见 Deepal.renewToken), 没有它才需要重新登录
    const refresh = Store.getRefresh(), member = Store.getMember();
    if (!member) { needLogin('登录已过期，请重新登录'); return r; }
    // 多个请求同时发现失效时, 只续期一次
    if (!renewing) {
      renewing = (async () => {
        // 用会员凭证换取新的车控凭证
        let n = { ok: false };
        try { n = await Deepal.renewToken(refresh, member); } catch (e) { /* 续期出错时按失败处理 */ }
        if (n.ok && n.token) {
          if (!Store.setSession(n.token, n.refreshToken || refresh)) toast('登录状态没能保存到本机，下次启动需要重新登录');
          S.token = n.token; return true;
        }
        return n;
      })().finally(() => { renewing = null; });
    }
    const fresh = await renewing;
    if (fresh !== true) {
      // 续期请求本身没发出去(断网等)时不算登录失效: 不设"需要登录"标记, 等网络恢复后再试
      if (fresh && fresh.netFail) { stopTimer(); $('hSub').textContent = '网络连接失败，正在重试'; syncGuest(); return r; }
      needLogin('登录已过期，请重新登录'); return r;
    }
    return fn(S.token);
  }

  function needLogin(msg) {
    // 只停掉轮询并提示, 不清除本机凭证: "失效"的判断可能出错(服务端故障等),
    // 误清会让用户被迫重新走短信登录, 而短信有每日上限。凭证只在用户主动"清除本机数据"时删除。
    // 留一个标记, 下次启动时先尝试续期, 续期不了再停在登录页(否则会反复"自动连接→失败")。
    localStorage.setItem('dl:needLogin', '1');
    stopTimer();
    S.token = ''; S.carId = ''; S.car = null;
    $('hTitle').textContent = '车辆账本';
    $('hSub').textContent = msg;
    renderAccount();
    resetPages();
    // 回到"我的"页并打开登录面板。面板可以关掉, 用户仍可继续预览
    switchTab('me'); openSettings();
  }

  // 清掉各数据页上一次的数据, 回到"暂无数据"
  function resetPages() {
    ['vSoc', 'vKm', 'vOdo', 'tCount', 'tKm', 'tTime', 'cN', 'cKwh', 'cCost', 'bDelta', 'bVolt', 'bCells'].forEach(id => { $(id).textContent = '--'; });
    ['tripsBody', 'chargeBody', 'cGo', 'tilesDoors', 'tyreGrid', 'envGrid'].forEach(id => { $(id).innerHTML = ''; });
    periodInit();
    ['cPower', 'cTyre', 'bGrade'].forEach(id => { $(id).textContent = '--'; $(id).className = 'chip'; });
    ['cCharge', 'cAvg', 'cFuel', 'cTime', 'bMax', 'bMin', 'bTime', 'bCap'].forEach(id => { $(id).textContent = '--'; });
    ['kmChart', 'monChart', 'socChart', 'chgChart', 'cellChart'].forEach(id => { $(id).innerHTML = ''; $(id).__sel = null; });
    ['staleHome', 'staleBatt'].forEach(id => { $(id).classList.remove('show'); });
    renderLedger(); renderData();
  }

  const staleTs = () => Math.floor(Date.now() / 1000) - S.dataTs > 1800;

  // ---------- 车况 ----------
  function renderHome(raw) {
    const soc = num(raw.remainPower, 0, 100);
    setUnit('vSoc', fmt(soc));
    setUnit('vKm', fmt(num(raw.remainedPowerMile, 0, 2000)));
    setUnit('vOdo', fmt(num(raw.totalOdometer, 0, 1e7), 0));   // 总里程显示整数, 与车机一致
    const charging = raw.chargeStatus === 1 || raw.chargeDisplayStatus === 2 || raw.batteryChargeStatus === 1;
    const on = raw.carStatus === 1;
    const st = $('cPower');
    st.textContent = charging ? '充电中' : (on ? '已上电' : '已熄火');
    st.className = 'chip ' + (charging ? 'warn' : on ? 'ok' : '');
    $('cCharge').textContent = charging ? '充电中' : '未充电';
    $('cAvg').textContent = fmt(num(raw.averageEnergyConsumption, 0, 60), 1) + ' kWh/100km';
    const oil = num(raw.remainedOilMile, 0, 2000);
    $('cFuel').textContent = (raw.remainingFuel == null ? '--' : raw.remainingFuel + '%') + ' / ' + (oil == null ? '--' : fmt(oil) + ' km');
    $('cTime').textContent = S.dataTs ? mdh(S.dataTs) : '--';
    const sh = $('staleHome');
    sh.classList.toggle('show', staleTs());
    sh.textContent = '车辆处于休眠，以下为休眠前最后一次上报的数据。';

    // 实测: 上电时 *DoorLock=1(未锁), 熄火锁车后=0; *Door 1=门开; energytrunk 1=开
    const unlocked = raw.driverDoorLock === 1 || raw.passengerDoorLock === 1;
    const doorOpen = raw.driverDoor === 1 || raw.passengerDoor === 1;
    const trunkOpen = raw.energytrunk === 1;
    const winDeg = [raw.leftAnteriorWindowDegree, raw.rightAnteriorWindowDegree, raw.leftRearWindowDegree, raw.rightRearWindowDegree];
    const winOpen = winDeg.some(v => Number(v) > 0.5);
    const gun = raw.acChargeGunConnectionState === 1 || raw.dcDhargeGunConnectionState === 1;
    const T = [
      [unlocked ? '未上锁' : '已上锁', !unlocked, '<rect x="5" y="10" width="14" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>'],
      [doorOpen ? '车门开启' : '车门关闭', !doorOpen, '<path d="M14 4H7a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V8z"/><path d="M14 4v4h4"/>'],
      [winOpen ? '车窗开启' : '车窗关闭', !winOpen, '<rect x="4" y="5" width="16" height="14" rx="2"/><path d="M4 12h16"/>'],
      [trunkOpen ? '后备箱开' : '后备箱关', !trunkOpen, '<path d="M4 16V9a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v7"/><path d="M3 16h18v3H3z"/>'],
    ];
    if (gun) T.push(['充电枪已连接', true, '<path d="M13 3 5 13.5h6L11 21l8-10.5h-6z"/>']);
    $('tilesDoors').innerHTML = T.map(([t, good, ic]) =>
      `<div class="tile ${good ? 'ok' : 'bad'}"><svg viewBox="0 0 24 24" aria-hidden="true">${ic}</svg><div class="t">${t}</div></div>`).join('');
    $('tilesDoors').classList.toggle('n5', T.length === 5);

    const TYRE = [['lf', '左前'], ['rf', '右前'], ['lr', '左后'], ['rr', '右后']];
    const tp = TYRE.map(([k, n]) => [n, num(raw[k + 'TyrePressure'], 100, 500)]);
    const warn = tp.some(([, v]) => v != null && (v < 240 || v > 300)) || ['lf', 'rf', 'lr', 'rr'].some(k => raw[k + 'PressureWarning'] === 1);
    const tb = $('cTyre');
    tb.textContent = tp.every(([, v]) => v == null) ? '--' : warn ? '需检查' : '正常';
    tb.className = 'chip ' + (warn ? 'bad' : 'ok');
    const cell = (v, u, n, color) =>
      `<div class="wcell"><div class="v num" style="${color ? 'color:' + color : ''}">${fmt(v)}<em>${u}</em></div><div class="k">${n}</div></div>`;
    const red = 'var(--red)';
    $('tyreGrid').className = 'grid4';
    $('tyreGrid').innerHTML = tp.map(([n, v]) => cell(v, '', n, v != null && (v < 240 || v > 300) ? red : '')).join('');
    const E = [['车内温度', num(raw.vehicleTemperature, -40, 60), '℃'], ['车外温度', num(raw.floatTemperature, -40, 60), '℃'], ['车内湿度', num(raw.innerHumidity, 0, 100), '%']];
    $('envGrid').className = 'grid3';
    $('envGrid').innerHTML = E.map(([n, v, u]) => cell(v, u, n)).join('');
  }

  // ---------- 行程 / 充电 (本机采样, 每次全量重算) ----------
  const loadSamples = () => (S.carId && Store.load(S.carId, 'samples', [])) || [];
  const sum = (a, f) => a.reduce((x, y) => x + (f(y) || 0), 0);
  const dur = ts => (ts < 3600 ? `${Math.round(ts / 60)} 分` : `${(ts / 3600).toFixed(1)} 小时`);

  // 时长: 45 分 / 1 小时 20 分
  // 时长文字。卡片里的宽度有限: 不足 1 小时显示分钟; 满 10 小时只显示小时数(带一位小数); 其间显示"X 小时 Y 分"
  // long=true 时始终显示"X 小时 Y 分"(用在行程明细里, 单次行程不会太长)
  const span = (secs, long) => {
    const m = Math.round(Math.max(secs, 0) / 60);
    if (m < 60) return `${m} 分`;
    if (!long && m >= 600) return `${(m / 60).toFixed(1)} 小时`;
    return `${Math.floor(m / 60)} 小时${m % 60 ? ' ' + (m % 60) + ' 分' : ''}`;
  };
  const weekday = ts => '周' + '日一二三四五六'[new Date(ts * 1000).getDay()];
  // 把记录按自然日分组, 返回 [{ts(当天0点, 秒), list}], 新的在前
  function groupByDay(list) {
    const map = new Map();
    for (const x of list) {
      const d = new Date(x.start * 1000); d.setHours(0, 0, 0, 0);
      if (!map.has(d.getTime())) map.set(d.getTime(), []);
      map.get(d.getTime()).push(x);
    }
    // 键是当天零点的毫秒数, 输出时换算成秒(页面里的日期函数都按秒计算)
    return [...map.entries()].sort((a, b) => b[0] - a[0]).map(([ms, l]) => ({ ts: ms / 1000, list: l.sort((a, b) => a.start - b.start) }));
  }
  const dayLabel = ts => `${md(ts)} ${weekday(ts)}`;

  // 某年或某月的行驶汇总, 全部来自云端的每日汇总:
  // {km, hours, n(行程明细的条数), missing(有里程但还没有行程明细的天数), months: {"YYYYMM": {km, hours}}}
  function tripsRange(p) {
    const days = loadCloud('days', {});
    const have = new Set(loadCloud('trips', []).map(t => t.d));
    const year = p.unit === 'year';
    const inRange = d => year ? d.slice(0, 4) === String(p.y) : d.slice(0, 6) === `${p.y}${p2(p.m)}`;
    const out = { km: 0, hours: 0, n: 0, missing: 0, months: {} };
    for (const d of Object.keys(days).sort()) {
      const v = days[d];
      if (!v || !inRange(d)) continue;
      const km = isFinite(v.km) ? v.km : 0;
      out.km += km; out.hours += v.hours || 0;
      if (km > 0 && !have.has(d)) out.missing++;
      const mk = d.slice(0, 6);
      const o = out.months[mk] = out.months[mk] || { km: 0, hours: 0 };
      o.km += km; o.hours += v.hours || 0;
    }
    for (const t of loadCloud('trips', [])) if (t.d && inRange(t.d)) out.n++;
    return out;
  }

  // 行程页: 跟随所选期间(某月或某年)。按月 = 汇总 + 每日里程图 + 这个月的行程; 按年 = 汇总 + 每月里程图, 点柱子后可进入某个月
  // 一趟行程的费用(估算): "约 ¥1.90", 烧过油的拆成电费和油费两项。算不出来(没有云端明细)时返回空。
  // 放在里程那一格里面、里程的下面: 不参与这一行的排布, 时间 / 均速 / 能耗的宽度不受影响

  function costRow(c) {
    if (!c) return '';
    const parts = [];
    if (c.elec != null) parts.push(c.lit > 0 ? `电 ¥${fmt(c.elec, 2)}` : `约 ¥${fmt(c.elec, 2)}`);
    if (c.oil != null) parts.push(`油 ¥${fmt(c.oil, 2)}`);
    else if (c.lit > 0) parts.push(`油 ${fmt(c.lit, 2)} 升`);
    return parts.length ? `<em class="cost">${parts.join(' · ')}</em>` : '';
  }

  function renderTrips() {
    const p = period.trips, year = p.unit === 'year';
    const cloud = loadCloud('trips', []);
    // 行程优先用云端明细(有准确起止时间和里程); 云端一条明细都还没有时退回本机采样
    const useCloud = cloud.length > 0;
    const inRange = d => year ? d.slice(0, 4) === String(p.y) : d.slice(0, 6) === `${p.y}${p2(p.m)}`;
    const rg = tripsRange(p);
    const distOf = t => (t.dist != null ? t.dist : t.km) || 0;
    let open = null, list;
    if (useCloud) list = cloud.filter(t => t.d && inRange(t.d));
    else {
      const r = Ledger.splitTrips(loadSamples());
      list = r.trips.filter(t => inRange(ymd(t.start))); open = r.open;
    }
    // 这段时间还没有云端每日汇总时(还没同步到), 汇总用行程明细累加
    if (!Object.keys(rg.months).length) {
      for (const t of list) {
        const mk = ymd(t.start).slice(0, 6);
        const o = rg.months[mk] = rg.months[mk] || { km: 0, hours: 0 };
        o.km += distOf(t); o.hours += (t.end - t.start) / 3600;
      }
      rg.km = sum(Object.values(rg.months), o => o.km);
      rg.hours = sum(Object.values(rg.months), o => o.hours);
      rg.n = list.length;
    }
    const synced = +(localStorage.getItem(`dl:${S.carId}:synced`) || 0);
    const today = ymd(Date.now() / 1000);
    const mkNow = today.slice(0, 6);
    // 这段时间的每日汇总取到了没有(没取到 = 正在同步, 或者云端已经不保留那么早的记录)
    const known = year ? Array.from({ length: 12 }, (_, i) => `${p.y}${p2(i + 1)}`).some(m => dayMonths().includes(m)) : dayMonths().includes(`${p.y}${p2(p.m)}`);
    const busy = !!syncing || (useCloud && rg.missing > 0);

    $('tKmK').textContent = year ? '全年里程 km' : '当月里程 km';
    $('tCountK').textContent = year ? '全年行程' : '当月行程';
    setStat('tKm', fmt(rg.km, 1));
    setStat('tTime', rg.hours > 0 ? span(rg.hours * 3600) : '--');
    // 行程明细还在同步时, 条数显示不出准确值; 同步结束后按已有的明细显示
    setStat('tCount', rg.missing && syncing ? '--' : fmt(rg.n));

    // ---- 行驶费用(估算) ----
    // 数据只来自云端的行驶记录(本机采样没有电耗和油耗), 所以没有云端数据时整块不显示。
    //   按月: 这个月的行程明细都在时, 每趟按行驶时段的电价算(见 Ledger.tripCosts), 结果最准;
    //         明细还没同步到的日子, 退回用当天的每日汇总按天算。
    //   按年: 不逐趟显示, 全部按每日汇总逐天算(Ledger.dayCost, 用全天平均电价)。
    const days = loadCloud('days', {});
    const daysOfYear = Object.keys(days).filter(d => inRange(d)).sort();
    // 有这段期间的每日汇总就能算费用。以前还要求「同步到过行程明细」(useCloud), 那没有必要:
    // 费用只用每日汇总就能算出来, 没有逐趋明细的日子按天算; 明细只是让按月的电费按行驶时段算得更准
    const costable = daysOfYear.length > 0;
    const price = S.settings.oilPrice;
    const costOf = {};
    let elecSum = 0, oilSum = 0, litSum = 0, litKm = 0, costN = 0;
    if (costable) {
      const detail = new Set((year ? [] : list).map(t => t.d));
      for (const d of daysOfYear) {
        const v = days[d];
        if (!v || !(v.km > 0)) continue;
        const tripsHere = !year && detail.has(d) ? list.filter(t => t.d === d) : null;
        if (tripsHere) {
          const r = Ledger.tripCosts(tripsHere, v, S.settings.tariff, price);
          tripsHere.forEach((t, i) => { costOf[t.start] = r[i]; });
          for (const c of r) {
            if (c.elec != null) elecSum += c.elec;
            if (c.lit > 0) { litSum += c.lit; litKm += c.oilKm; }
            if (c.oil != null) oilSum += c.oil;
          }
          costN += r.length;
        } else {
          // 这一天没有逐趟明细: 用每日汇总按天算
          const c = Ledger.dayCost(v, S.settings.tariff, price);
          elecSum += c.elec;
          if (c.lit > 0) { litSum += c.lit; litKm += v.oilKm || 0; }
          if (c.oil != null) oilSum += c.oil;
        }
      }
    }
    // 这段时间的行程里用过油, 才显示油费和油价设置(纯电车型的油耗恒为 0, 所以不会看到)
    // 金额按"分"累加后再转回元: 逐项先舍入再相加会累积误差, 浮点直接相加会出现 0.1 + 0.2 式的尾数
    const cents = x => Math.round(x * 100);
    elecSum = cents(elecSum); oilSum = cents(oilSum);
    // 油费行: 增程车所选期间烧过油才显示; 纯电车永远不显示(即使历史数据里有异常的油耗值)
    const hasOil = S.isEREV && litKm > 0;
    const oilKnown = hasOil && price > 0;
    const partial = !year && (!!syncing || rg.missing > 0);     // 行程明细还在同步时合计偏小
    const km = sum(daysOfYear.filter(d => days[d] && days[d].km > 0), d => days[d].km);
    const total = (elecSum + oilSum) / 100;
    const done = costable && !partial && (oilKnown || !hasOil);     // 合计算得出来: 数据齐、油费不缺油价
    // 油电对比: 同样的里程全靠烧油要花多少油费。对比用的油耗由用户填写, 没填时用本车这段时间烧油行驶时的实际油耗
    const ownFuel = litKm > 0 ? litSum / litKm * 100 : 0;
    const cmpFuel = S.settings.cmpFuel > 0 ? S.settings.cmpFuel : ownFuel;
    const fuelOnly = Ledger.fuelOnlyCost(km, cmpFuel, price);
    const saved = fuelOnly != null && done ? Math.round(fuelOnly * 100 - (elecSum + oilSum)) / 100 : null;
    const costCard = $('tCostCard');
    costCard.hidden = !costable;
    $('tCostTitle').hidden = !costable;
    if (costable) {
      // 说明文字(如对比油耗的取值)放在数值的下方, 不和数值挤在一行: 内容长时会把左边的标题挤到折行
      const row = (k, v, extra) => `<div class="kv"><span>${k}</span><b class="num">${v}${extra ? `<small>${extra}</small>` : ''}</b></div>`;
      // 入口都打开同一个面板(油价 + 对比油耗)。"本车实际油耗"只在所选期间烧过油时才有: 增程车可以留空对比油耗, 纯电车必须填
      const entry = text => `<button type="button" class="linklike" data-open="oil">${text}</button>`;
      const needFuel = !S.isEREV;                        // 纯电车: 没有本车实际油耗, 对比油耗必须填(按官方功能码判断, 与所选期间的数据无关)
      const cmpReady = price > 0 && cmpFuel > 0;
      costCard.innerHTML =
        // 纯电车只有电费一项: 不再重复一行"合计"(它和电费是同一个数), 每公里均价直接放在电费下面
        row('电费', hasOil ? (costN || !partial ? `¥${fmt(elecSum / 100, 2)}` : '--')
          : (done ? `¥${fmt(total, 2)}` : '--'), !hasOil && done && km > 0 ? `${fmt(total / km, 2)} 元/km` : (!hasOil && partial ? '明细同步中' : ''))
        + (hasOil ? row('油费', oilKnown ? `¥${fmt(oilSum / 100, 2)}` : entry(price > 0 ? '修改油价' : '填写油价'), `约 ${fmt(litSum, 1)} 升`) : '')
        + (hasOil ? row('合计', done ? `¥${fmt(total, 2)}` : '--', done && km > 0 ? `${fmt(total / km, 2)} 元/km` : partial ? '明细同步中' : '') : '')
        // 比纯油车省了多少: 同样里程全烧油的油费, 减去实际的电费加油费。
        // 需要油价和对比油耗两个数: 增程车没填对比油耗时用本车实际油耗; 纯电车没有实际油耗, 要用户填一个
        + (price <= 0
          ? row('比全烧油省', '--', needFuel ? '填写油价和对比油耗后可对比' : '填写油价后可对比')
          : needFuel && !(S.settings.cmpFuel > 0)
            ? row('比全烧油省', entry('填写对比油耗'))
            : row('比全烧油省', done ? `¥${fmt(saved, 2)}` : '--', `${fmt(cmpFuel, 1)} 升/100km 全烧油约 ¥${fmt(fuelOnly, 2)}`));
      // 卡片下面只放一个入口, 同时改油价和对比油耗。对比还算不出来时不放: 那时对比行里已经有"填写"的入口, 再放一个就重复了
      if (price > 0 && (S.settings.cmpFuel > 0 || !needFuel)) costCard.insertAdjacentHTML('beforeend', entry('修改油价 / 对比油耗'));
      const openOil = () => {
        $('fOil').value = price > 0 ? price : ''; $('fOilErr').textContent = '';
        $('fCmp').value = S.settings.cmpFuel > 0 ? S.settings.cmpFuel : ''; $('fCmpErr').textContent = '';
        // 纯电车没有本车实际油耗: 对比油耗必须填, 输入框下面的说明跟着变
        $('cmpHint').textContent = needFuel ? '这辆车没有实际油耗，请填一个用来对比的油耗。' : '留空则用本车烧油行驶时的实际油耗。';
        openSheet('mOil');
      };
      for (const b of costCard.querySelectorAll('[data-open="oil"]')) b.addEventListener('click', openOil);
      // 保存时要知道有没有本车实际油耗可用(决定对比油耗是否必填)
      $('tCostNote').textContent = price > 0 ? `油价 ${fmt(price, 2)} 元 / 升` : '估算';
    }

    // ---- 图表: 按月看每天的里程, 按年看每个月的里程 ----
    // 没有云端每日汇总的日子(或只用本机采样时), 里程用当天的行程明细相加
    const byDay = new Map();
    for (const t of list) { const k = t.d || ymd(t.start); byDay.set(k, (byDay.get(k) || 0) + distOf(t)); }
    const cloudDays = loadCloud('days', {});
    const items = year
      ? Array.from({ length: 12 }, (_, i) => {
        const mk = `${p.y}${p2(i + 1)}`, o = rg.months[mk];
        return { v: o ? o.km : 0, dim: !o, label: `${i + 1}月`,
          tip: o ? `${p.y}年${i + 1}月 · <b>${fmt(o.km, 1)}</b> km` : `${p.y}年${i + 1}月 · ${mk > mkNow ? '尚未到' : '无记录'}` };
      })
      : Array.from({ length: new Date(p.y, p.m, 0).getDate() }, (_, i) => {
        const d = `${p.y}${p2(p.m)}${p2(i + 1)}`, v = cloudDays[d];
        const km = v && isFinite(v.km) ? v.km : (useCloud ? null : (byDay.get(d) || 0));
        return { v: km || 0, dim: km == null, label: `${i + 1}`,
          tip: km == null ? `${p.m}月${i + 1}日 · ${d > today ? '统计中' : '无记录'}` : `${p.m}月${i + 1}日 · <b>${fmt(km, 1)}</b> km` };
      });
    const mode = `t:${year ? 'y' : 'm'}:${p.y}:${p.m}`;
    // 图表每次重画都是新建的, 上次选中的柱子记在渲染前的旧图上; 期间没变就沿用它
    const old = $('tChart');
    const keep = old && old.__mode === mode ? old.__sel : null;
    const hasKm = items.some(it => !it.dim);
    $('tripsBody').innerHTML = `
      <div class="sec-title"><span>${year ? '每月里程' : '每日里程'}</span><small>${hasKm ? `共 ${fmt(sum(items, it => it.v), 1)} km` : ''}</small></div>
      <div class="card"><div class="chart-tip" id="tTip">点按柱子查看数值</div><svg class="chart touch" id="tChart" viewBox="0 0 340 150" role="img" aria-label="${year ? '每月里程' : '每日里程'}图"></svg></div>
      ${year ? '<button class="btn ghost" id="tGoMonth" style="margin:10px 0 0"></button>' : ''}`;
    const chart = $('tChart');
    chart.__mode = mode; chart.__sel = keep;
    barChart(chart, items, $('tTip'), { onSel: updGo });
    $('tTip').innerHTML = items[chart.__sel] ? items[chart.__sel].tip : '点按柱子查看数值';
    // 按年查看时: 图下面有一个按钮, 进入当前选中的那个月
    function updGo() {
      if (!year) return;
      const i = chart.__sel == null ? items.length - 1 : chart.__sel;
      const o = rg.months[`${p.y}${p2(i + 1)}`];
      const b = $('tGoMonth');
      b.disabled = !o;
      b.textContent = o ? `查看 ${p.y}年${i + 1}月 的行程` : `${p.y}年${i + 1}月没有行驶记录`;
      b.onclick = () => { periodSet('trips', { unit: 'month', y: p.y, m: i + 1 }); window.scrollTo(0, 0); };
    }
    updGo();

    // ---- 行程列表(只在按月查看时显示; 按年查看只看上面的每月里程图, 点柱子或"查看某月"进入某个月再看明细) ----
    const openRow = !year && open && inRange(ymd(open.ts)) ? `<div class="day"><div class="ev"><div class="time">${hm(open.ts)}<i>→</i>现在</div><div class="meta">行驶中</div><div class="val"><small>进行中</small></div></div></div>` : '';
    let body = openRow;
    if (!year) body = groupByDay(list).map(g => `
      <div class="day"><div class="day-head"><b>${dayLabel(g.ts)}</b><span>${g.list.length} 趟 · 共 ${fmt(sum(g.list, distOf), 1)} km</span></div>
      ${g.list.map(t => `
        <div class="ev"><div class="time">${hm(t.start)}<i>→</i>${hm(t.end)}</div>
          <div class="meta">${span(t.end - t.start, true)}${useCloud ? `<span>均速 <b>${fmt(t.speed, 0)}</b> km/h</span><span>能耗 <b>${fmt(t.kwh100, 1)}</b> kWh/100km</span>` : ''}</div>
          <div class="val"><b>${fmt(distOf(t), 1)}</b><small>km</small>${costRow(costOf[t.start])}</div></div>`).join('')}</div>`).join('') + openRow;
    if (!year && !body) {
      // 云端每日汇总里有里程, 但行程明细还没取到: 是"还在同步", 不是"没有行驶"
      const waiting = (rg.km > 0 && !list.length && !!syncing) || busy || !known;
      // 没有绑定车辆时(登录了但账号下没有车), 既不是在同步也不是没有行驶
      const why = !S.token ? '登录后自动同步深蓝云端的行驶记录' : !S.carId ? '这个账号下没有绑定车辆，登录车主本人的手机号后可以看到行驶记录' : waiting ? '行程明细还在同步，稍等片刻或点右上角按钮更新' : '这段时间没有行驶记录';
      body = `<div class="empty"><strong>${waiting && rg.km > 0 ? '正在同步行程明细' : '没有行驶记录'}</strong>${why}</div>`;
    }
    // 按年查看时数据来源的说明跟着图表走(列表没有了, 说明单独放)
    const yearNote = year && !Object.keys(rg.months).length
      ? `<div class="empty"><strong>${busy || !known ? '正在同步…' : '这一年没有行驶记录'}</strong></div>` : '';
    const note = Object.keys(rg.months).length
      ? `数据来自深蓝云端${synced ? '，更新于 ' + hm(synced) : ''}${rg.missing ? '，部分行程明细还在同步' : ''}`
      : S.carId ? '按分钟级采样切割，里程取自车辆总里程表' : '';
    $('tripsBody').insertAdjacentHTML('beforeend', body + yearNote
      + `<p class="note" style="font-size:12px;color:var(--muted);margin:6px 4px 0;line-height:1.7">${note}。下拉页面或点右上角按钮可以更新。</p>`);
  }

  function chargeMonths() {
    const out = {};
    for (const y of Object.values(loadCloud('chargeYears', {}) || {})) {
      for (const m of (y && y.months) || []) {
        if (!/^\d{6}$/.test(m.m)) continue;
        out[m.m] = { kwh: m.kwh, hours: m.hours, days: m.days || [] };
      }
    }
    return out;
  }

  // 充电页: 跟随所选期间(某月或某年)。按月 = 汇总 + 每日充电量图 + 这个月的充电记录; 按年 = 汇总 + 每月充电量图, 点柱子后可进入某个月
  function renderCharges() {
    const p = period.charge, year = p.unit === 'year';
    const months = chargeMonths();
    // 逐次明细: 最近一个月的云端充电报告(有准确起止时间和电量) + 本机采样检测到的充电
    const cloud = loadCloud('charges', []);
    const { events } = Ledger.detectCharges(loadSamples(), { ...S.settings, capacity: capacityInUse() });
    const local = events.filter(e => e.kwh != null).map(e => ({ start: e.start, end: e.end, hours: (e.end - e.start) / 3600, kwh: e.kwh, type: 'local' }));
    // 本机检测到的充电如果与云端某次记录的时间段重叠(或开始时间相差 30 分钟以内), 就是同一次充电, 只保留云端那条
    // (云端记录有准确的电量和起止时间; 本机检测只有 App 打开时的采样, 时间和电量都会有偏差)
    const sameCharge = (a, b) => a.start <= b.end + 60 && b.start <= a.end + 60 || Math.abs(a.start - b.start) < 1800;
    const seen = new Set();
    const list = [...cloud, ...local.filter(l => !cloud.some(c => sameCharge(l, c)))].filter(c => {
      const k = Math.round(c.start / 300);
      if (seen.has(k)) return false;
      seen.add(k); return true;
    }).sort((a, b) => b.start - a.start);
    const synced = +(localStorage.getItem(`dl:${S.carId}:synced`) || 0);
    const today = ymd(Date.now() / 1000);
    const mkNow = today.slice(0, 6);
    const mk = `${p.y}${p2(p.m)}`;
    const monthOf = c => ymd(c.start).slice(0, 6);
    // 所选期间里的逐次记录
    const sel = list.filter(c => year ? monthOf(c).slice(0, 4) === String(p.y) : monthOf(c) === mk);
    // 电费: 按充电起止时间跨越的时段分别计价(只有逐次记录能算)
    const price = c => Ledger.chargeCost(c.start, c.end, c.kwh || 0, S.settings.tariff);
    // 每月充电量: 云端按年的记录是准的; 云端还没有这个月的汇总时(当月, 或按年的记录没取到)用逐次记录相加
    const hasMonth = k => !!months[k] || list.some(c => monthOf(c) === k);
    const monthKwh = k => months[k] ? months[k].kwh : sum(list.filter(c => monthOf(c) === k), c => c.kwh);
    const range = year ? Array.from({ length: 12 }, (_, i) => `${p.y}${p2(i + 1)}`) : [mk];
    const mon = year ? null : months[mk];
    const yRec = year ? (loadCloud('chargeYears', {})[p.y] || null) : null;
    // 有充电的天数: 按年的记录里按天汇总的, 加上逐次记录覆盖到的日子
    const daySet = new Set();
    for (const k of range) for (const dy of (months[k] ? months[k].days : [])) if (dy.kwh > 0) daySet.add(dy.d);
    for (const c of sel) if (c.kwh > 0) daySet.add(ymd(c.start));
    const kwh = year ? sum(range, monthKwh) : (mon ? mon.kwh : sum(sel, c => c.kwh));
    const count = year ? (yRec ? yRec.count : 0) : sel.length;
    const days = daySet.size;

    $('cKwhK').textContent = year ? '全年电量 kWh' : '当月电量 kWh';
    // 更早的月份云端只有按天的汇总, 没有每一次的记录: 这时第二格显示充电天数, 电费也算不出来
    const byDayOnly = !year && !sel.length && !!mon;
    $('cNK').textContent = byDayOnly ? '充电天数' : year ? '全年次数' : '当月次数';
    $('cCostK').textContent = year ? '充电天数' : '当月电费 元';
    setStat('cKwh', fmt(kwh, 1));
    setStat('cN', year ? (yRec ? fmt(count) : '--') : fmt(byDayOnly ? days : count));
    setStat('cCost', year ? fmt(days) : (sel.length ? fmt(sum(sel, price), 1) : '--'));

    // ---- 图表: 按月看每天的充电量, 按年看每个月的充电量 ----
    // 所选月份里, 逐次记录覆盖到的日子以逐次记录为准, 其余日子用云端按天的汇总
    const detailDay = new Map();
    for (const c of sel) if (!year) detailDay.set(ymd(c.start), (detailDay.get(ymd(c.start)) || 0) + (c.kwh || 0));
    const monDays = new Map(((mon && mon.days) || []).map(dy => [dy.d, dy.kwh]));
    const items = year
      ? range.map((k, i) => ({ v: monthKwh(k), dim: !hasMonth(k), label: `${i + 1}月`,
        tip: hasMonth(k) ? `${p.y}年${i + 1}月 · <b>${fmt(monthKwh(k), 1)}</b> kWh` : `${p.y}年${i + 1}月 · ${k > mkNow ? '尚未到' : '无记录'}` }))
      : Array.from({ length: new Date(p.y, p.m, 0).getDate() }, (_, i) => {
        const d = `${p.y}${p2(p.m)}${p2(i + 1)}`;
        const v = detailDay.has(d) ? detailDay.get(d) : monDays.get(d);
        return { v: v || 0, dim: v == null, label: `${i + 1}`,
          tip: v == null ? `${p.m}月${i + 1}日 · ${d > today ? '统计中' : '无充电'}` : `${p.m}月${i + 1}日 · <b>${fmt(v, 1)}</b> kWh` };
      });
    const mode = `c:${year ? 'y' : 'm'}:${p.y}:${p.m}`;
    const chart = $('chgChart');
    // 期间变了就不再沿用上次选中的柱子(按年 12 根, 按月 28-31 根)
    if (chart.__mode !== mode) { chart.__mode = mode; chart.__sel = null; }
    $('cChartTitle').textContent = year ? '每月充电量' : '每日充电量';
    $('cChartNote').textContent = items.some(it => !it.dim) ? `共 ${fmt(sum(items, it => it.v), 1)} kWh` : '';
    barChart(chart, items, $('chgTip'), { onSel: updGo });
    $('chgTip').innerHTML = items[chart.__sel] ? items[chart.__sel].tip : '点按柱子查看数值';
    // 按年查看时: 图下面有一个按钮, 进入当前选中的那个月
    $('cGo').innerHTML = year ? '<button class="btn ghost" id="cGoMonth" style="margin:10px 0 0"></button>' : '';
    function updGo() {
      const b = $('cGoMonth');
      if (!b) return;
      const i = chart.__sel == null ? items.length - 1 : chart.__sel;
      const k = `${p.y}${p2(i + 1)}`;
      b.disabled = !hasMonth(k);
      b.textContent = hasMonth(k) ? `查看 ${p.y}年${i + 1}月 的充电记录` : `${p.y}年${i + 1}月没有充电记录`;
      b.onclick = () => { periodSet('charge', { unit: 'month', y: p.y, m: i + 1 }); window.scrollTo(0, 0); };
    }
    updGo();

    // ---- 充电记录(按月查看时) ----
    $('cListTitle').parentElement.classList.toggle('hide', year);
    $('chargeBody').innerHTML = year ? '' : chargeListHtml(sel, mon);
    const note = [];
    if (!year) {
      if (sel.length) note.push('有起止时间的为逐次记录');
      if (mon && mon.days.some(dy => !sel.some(c => ymd(c.start) === dy.d))) note.push('更早的为云端按天汇总的记录');
      note.push('电费按下方电价估算');
    } else {
      // 说明的开头已经是"来自深蓝云端的充电报告", 这里不再重复一遍
      if (!yRec) note.push('今年的记录还在同步');
      note.push('点图表上方的"年 / 月"切回按月查看，可以看每一次充电的记录');
    }
    if (synced) note.push(`更新于 ${hm(synced)}`);
    $('chargeBody').insertAdjacentHTML('beforeend',
      `<p class="note" style="font-size:12px;color:var(--muted);margin:6px 4px 0;line-height:1.7">来自深蓝云端的充电报告。${note.filter(Boolean).join('；')}。下拉页面或点右上角按钮可以更新。</p>`);
  }

  // 一次充电的电费(估算): "约 ¥9.60", 在电量下面。只有逐次记录(有起止时间)算得出来; 按天汇总的记录没有起止时间, 不显示
  function cCostRow(c) {
    const cost = Ledger.chargeCost(c.start, c.end, c.kwh || 0, S.settings.tariff);
    return cost == null ? '' : `<em class="cost">约 ¥${fmt(cost, 2)}</em>`;
  }
  // 某个月的充电记录: 逐次记录按天分组; 云端按天汇总里、还没有被逐次记录覆盖到的日子, 每天一行
  function chargeListHtml(sel, mon) {
    const fmtDay = d => `${+d.slice(4, 6)}月${+d.slice(6, 8)}日`;
    // 充电类型: 0 在实测中对应家用慢充(约 6.5 kW); 其他取值没有样本, 只显示编号不猜测。记录里没有这个字段时不显示标记(不显示 "undefined")
    const typeName = c => c.type === 'local' ? '本机记录' : (c.type === '0' ? '慢充' : (c.type == null || c.type === '' ? '' : `类型 ${c.type}`));
    let html = groupByDay(sel).map(g => `
      <div class="day"><div class="day-head"><b>${dayLabel(g.ts)}</b><span>${g.list.length} 次 · 共 ${fmt(sum(g.list, c => c.kwh), 1)} kWh</span></div>
      ${g.list.map(c => `
        <div class="ev"><div class="time">${hm(c.start)}<i>→</i>${hm(c.end)}</div>
          <div class="meta">${typeName(c) ? `<span class="tag">${typeName(c)}</span>` : ''}${span(c.end - c.start, true)}${c.hours > 0 ? `<span>平均功率 <b>${fmt(c.kwh / c.hours, 1)}</b> kW</span>` : ''}</div>
          <div class="val"><b>${fmt(c.kwh, 1)}</b><small>kWh</small>${cCostRow(c)}</div></div>`).join('')}</div>`).join('');
    const detailDays = new Set(sel.map(c => ymd(c.start)));
    // 这个月里, 云端按天汇总的记录中还没有被逐次记录覆盖到的日子: 每天一行
    const rest = ((mon && mon.days) || []).slice().sort((a, b) => b.d.localeCompare(a.d)).filter(dy => !detailDays.has(dy.d));
    for (const dy of rest) {
      html += `<div class="day"><div class="day-head"><b>${fmtDay(dy.d)}</b><span>按天汇总</span></div>
        <div class="ev"><div class="time">充电时长</div><div class="meta">${dy.hours > 0 ? span(dy.hours * 3600, true) : '--'}</div>
          <div class="val"><b>${fmt(dy.kwh, 1)}</b><small>kWh</small></div></div></div>`;
    }
    if (!html) return `<div class="empty"><strong>这个月没有充电记录</strong>${!S.token ? '登录后自动同步深蓝云端的充电记录' : !S.carId ? '这个账号下没有绑定车辆，登录车主本人的手机号后可以看到充电记录' : syncing ? '正在同步…' : ''}</div>`;
    return html;
  }

  // 重画两个页面。期间选择条上的"上一个 / 下一个"能不能点, 取决于本机已有哪些年份的记录,
  // 而这些记录是同步过程中陆续到来的, 所以每次重画都要一并刷新选择条(不能只在切换期间时刷新)
  function renderLedger() { renderPeriodBar('trips'); renderPeriodBar('charge'); renderTrips(); renderCharges(); renderTariffTable(); }

  // ---------- 电池 ----------
  function cellsOf(raw) {
    const out = [];
    for (const b of (raw && raw.nevChargeSystemVoltageDtoList) || []) {
      for (const v of b.batteryVoltage || []) {
        const f = num(v, 0, 10);
        if (f != null) out.push(f);
      }
    }
    return out;
  }
  function renderBatt(raw) {
    const cells = cellsOf(raw);
    // 车休眠时总压上报为 0, 不是真实读数
    const sysV = num(raw && raw.totalVoltage, 1, 1000);
    setStat('bVolt', fmt(sysV, 1));
    setStat('bCells', fmt(cells.length));
    $('bTime').textContent = S.dataTs ? mdh(S.dataTs) : '--';
    // 电池容量: 用户填写的值优先, 其次是 App 测算的
    const cap = capacityInUse();
    $('bCap').textContent = cap > 0 ? `${fmt(cap, 1)} kWh` : '待测算';
    $('bCap').title = capSource();
    const g = $('bGrade');
    g.textContent = staleTs() ? '休眠前数据' : '--';
    g.className = 'chip' + (staleTs() ? ' warn' : '');
    $('staleBatt').classList.toggle('show', staleTs());
    $('staleBatt').textContent = '车辆休眠后不再上报单体电压，显示的是休眠前的数据。';
    if (!cells.length) {
      setStat('bDelta', '--'); $('bMax').textContent = $('bMin').textContent = '--';
      $('cellChart').innerHTML = '<text x="170" y="80" text-anchor="middle">车辆上电后才有单体电压数据</text>';
      return;
    }
    const lo = Math.min(...cells), hi = Math.max(...cells), delta = +(hi - lo).toFixed(4);
    setStat('bDelta', fmt(delta, 3));
    $('bMax').textContent = fmt(hi, 3) + ' V';
    $('bMin').textContent = fmt(lo, 3) + ' V';
    g.textContent = delta < 0.03 ? '一致性良好' : delta < 0.05 ? '正常' : '建议关注';
    g.className = 'chip ' + (delta < 0.05 ? 'ok' : 'warn');
    // 按电压值分组的分布图 (单位 mV, 相对最低值)。逐单体画 114 根柱子太密, 且量化误差会被放大成"高低不齐"
    const W = 340, H = 150, L = 30, R = 8, T2 = 10, B = 24;
    const loMv = Math.round(lo * 1000);
    const rel = cells.map(v => Math.round(v * 1000) - loMv);
    const maxRel = Math.max(...rel);
    const buckets = new Map();
    rel.forEach(r => buckets.set(r, (buckets.get(r) || 0) + 1));
    const keys = [];
    for (let r = 0; r <= maxRel; r++) keys.push(r);
    const maxN = Math.max(...buckets.values(), 1);
    const y = n => T2 + (1 - n / maxN) * (H - T2 - B);
    const colW = (W - L - R) / keys.length;
    // 柱宽: 与其它图表一致(列宽的 72%); 只有一两组时不在整张图上铺开, 保持常规宽度并居中
    const bw = Math.min(colW * 0.72, 44);
    const x0 = L + ((W - L - R) - (bw * keys.length + (colW * 0.28) * (keys.length - 1))) / 2;
    const bars = keys.map((r, i) => {
      const n = buckets.get(r) || 0;
      const h = Math.max(y(0) - y(n), n > 0 ? 2 : 0);
      return `<rect x="${(x0 + i * (bw + colW * 0.28)).toFixed(2)}" y="${(y(0) - h).toFixed(2)}" width="${bw.toFixed(2)}" height="${h.toFixed(2)}" rx="1" fill="${n ? 'var(--green)' : 'var(--bar-dim)'}"><title>高出最低 ${r} mV: ${n} 个单体</title></rect>`;
    }).join('');
    // 纵轴: 0 到顶画 4 格(5 条线)。顶端的刻度不低于最多的那一组, 并且能被 4 整除, 这样每个刻度都是整数(个数不会是半个)
    const topN = Math.max(Math.ceil(maxN / 4) * 4, 4);
    const grid = [0, 1, 2, 3, 4].map(k => {
      const v = topN * k / 4;
      return `<line class="axis${k ? '' : ' base'}" x1="${L}" x2="${W - R}" y1="${y(v).toFixed(2)}" y2="${y(v).toFixed(2)}"/><text x="${L - 5}" y="${(y(v) + 3).toFixed(2)}" text-anchor="end">${Number.isInteger(v) ? v : v.toFixed(1)}</text>`;
    }).join('');
    // 横轴: 左边写最低电压, 右边写最高比最低高出多少。两端分别贴左沿和右沿, 柱子很多时也不会挤到一起
    $('cellChart').innerHTML = grid + bars
      + `<text x="${L}" y="${H - 6}" text-anchor="start">最低 ${lo.toFixed(3)}V</text>`
      + `<text x="${W - R}" y="${H - 6}" text-anchor="end">最高 +${maxRel} mV</text>`;
  }

  // ---------- 可点按的图表 ----------
  // 每根柱子配一个画满整列高的透明热区(柱子矮时也容易点中); 点按或在图上横向拖动时选中对应的一根,
  // 数值显示在图表上方的提示条里(手机上没有悬停, <title> 提示点不出来)。
  // state 记在元素上: 重绘同一张图时保留上次选中的列
  // bindChart 的 count 为柱子数量; padL / padR 是绘图区左右留白占整张图宽度的比例(纵轴刻度、右边距)。
  // 把点按位置换算成柱子序号时必须先扣除这部分留白, 否则点第 i 根柱子会选中它左边的那一根
  // 柱子数量和留白比例记在元素上: 事件只在第一次绑一次, 而同一张图的柱子数量以后可能会变(例如按月 31 根 ↔ 按年 12 根),
  // 处理点按时必须用当前的值来换算, 不能用绑定时的那一份
  function bindChart(svg, count, onPick, padL = 0, padR = 0) {
    svg.__count = count; svg.__padL = padL; svg.__padR = padR; svg.__onPick = onPick;
    const pick = clientX => {
      const r = svg.getBoundingClientRect();
      const inner = r.width * (1 - svg.__padL - svg.__padR);
      const i = Math.max(0, Math.min(svg.__count - 1, Math.floor((clientX - r.left - r.width * svg.__padL) / inner * svg.__count)));
      if (i !== svg.__sel) { svg.__sel = i; svg.__onPick(i); }
    };
    if (!svg.__bound) {
      svg.__bound = true;
      svg.addEventListener('pointerdown', e => { svg.setPointerCapture(e.pointerId); pick(e.clientX); });
      svg.addEventListener('pointermove', e => { if (e.buttons || e.pressure > 0) pick(e.clientX); });
    }
  }
  // 柱状图。items: [{v, dim(没有记录), label(横轴标签), tip(选中时提示条显示的 HTML)}]
  function barChart(svg, items, tipEl, opts = {}) {
    const W = 340, H = 150, L = 36, R = 6, T = 10, B = 22;
    const n = items.length;
    const maxV = opts.max || Math.max(...items.map(it => it.v || 0), 1);
    // 纵轴刻度取"好看的数": 1/2/5 × 10 的整数次幂。画 4 格(5 条线: 0 到顶), 顶端的刻度要高于最大值
    const step = [1, 2, 2.5, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 2500, 5000].find(x => x * 4 >= maxV) || 5000;
    const top = step * 4;
    const y = v => T + (1 - v / top) * (H - T - B);
    const bw = (W - L - R) / n;
    const tickText = v => (v >= 1000 ? (+(v / 1000).toFixed(1)) + 'k' : +v.toFixed(1));
    // 第一次画这张图时默认选中最后一根有记录的柱子(最近的一个有数据的日子), 打开页面就能看到最新的数值;
    // 选中的序号超出柱子数量时(图从按月的 31 根换成按年的 12 根)也回到这一根。
    // (不选最后一根: 它常常是还没到或没有记录的日子, 既看不到数值, 也看不到高亮)
    if (n && (svg.__sel == null || svg.__sel >= n)) {
      svg.__sel = n - 1;
      for (let k = n - 1; k >= 0; k--) if (!items[k].dim) { svg.__sel = k; break; }
    }
    const sel = svg.__sel;
    // 没有记录的项画一个很矮的灰色占位柱, 这样能看出"这里有图、只是没数据", 与"数值为 0"区分开
    const bars = items.map((it, i) => {
      const v = it.v || 0;
      const h = it.dim ? 4 : Math.max(y(0) - y(v), v > 0 ? 1.5 : 0);
      // 选中的柱子是数据色原色, 其它柱子是同一个颜色浅一档(样式 .bar-rest): 只用一种颜色就分出选中。
      // 柱子底角是方的, 只有顶上的两个角略圆(用一条路径画出)
      const col = it.dim ? 'var(--bar-dim)' : i === sel ? 'var(--bar-sel)' : 'var(--green)';
      const x = L + i * bw + bw * 0.14, w = bw * 0.72, r = Math.min(2, w / 2, h / 2), yt = y(0) - h;
      return `<rect class="${it.dim || i === sel ? '' : 'bar-rest'}" x="${x.toFixed(2)}" y="${yt.toFixed(2)}" width="${w.toFixed(2)}" height="${h.toFixed(2)}" rx="${r.toFixed(2)}" fill="${col}"/>`
        + `<rect class="hit" data-i="${i}" x="${(L + i * bw).toFixed(2)}" y="0" width="${bw.toFixed(2)}" height="${H - B}"/>`;
    }).join('');
    // 基线画得比网格线略重, 其余是 4 条浅线
    const ticks = [0, 1, 2, 3, 4].map(k =>
      `<line class="axis${k ? '' : ' base'}" x1="${L}" x2="${W - R}" y1="${y(step * k).toFixed(2)}" y2="${y(step * k).toFixed(2)}"/><text x="${L - 6}" y="${(y(step * k) + 3.5).toFixed(2)}" text-anchor="end">${tickText(step * k)}</text>`).join('');
    // 横轴标签: 首尾两个分别贴左沿和右沿, 中间的均匀分布, 最多 5 个。首尾用 start/end 对齐, 避免最后两个标签挤在一起重叠
    const maxLabels = Math.min(n >= 20 ? 5 : n, 6);
    const labIdx = Array.from({ length: maxLabels }, (_, k) => Math.round(k * (n - 1) / (maxLabels - 1 || 1)));
    const labels = labIdx.map((i, k) =>
      `<text x="${(L + i * bw + bw / 2).toFixed(2)}" y="${H - 6}" text-anchor="${k === 0 ? 'start' : k === maxLabels - 1 ? 'end' : 'middle'}">${esc(items[i].label)}</text>`).join('');
    svg.innerHTML = n ? ticks + bars + labels : '';
    // 点按柱子: 显示数值并重画(选中的柱子变色)
    bindChart(svg, n, () => { tipEl.innerHTML = items[svg.__sel].tip; barChart(svg, items, tipEl, opts); }, L / W, R / W);
    // 通知调用方选中状态可能变了(例如更新"查看某月"的按钮)
    if (opts.onSel) opts.onSel();
  }

  // 按日期分组求和: [{ts, v}], 只保留 from 之后(含)的记录。keyOf 把记录时间换成所在日的零点时间
  function sumByDay(list, from, valueOf) {
    const map = new Map();
    for (const x of list) {
      if (x.start < from) continue;
      const d = new Date(x.start * 1000); d.setHours(0, 0, 0, 0);
      const k = d.getTime() / 1000;
      map.set(k, (map.get(k) || 0) + (valueOf(x) || 0));
    }
    return map;
  }

  // ---------- 数据 ----------
  function renderData() {
    const smp = loadSamples();
    const since = Math.floor(Date.now() / 1000) - 30 * 86400;
    // 每日里程优先用云端每日汇总; 云端没同步到的日子退回本机采样(按识别出的行程累加), 两个页面口径一致
    const cloudDays = loadCloud('days', {});
    const keyOf = ymdk => ymdk.slice(0, 4) + '-' + ymdk.slice(4, 6) + '-' + ymdk.slice(6, 8);
    const km = {};
    for (const t of Ledger.splitTrips(smp).trips) {
      if (t.start >= since && t.dist) km[dayKey(t.start)] = (km[dayKey(t.start)] || 0) + t.dist;
    }
    for (const k of Object.keys(cloudDays)) {
      const v = cloudDays[k];
      if (v && isFinite(v.km)) km[keyOf(k)] = v.km;
    }
    const days = [];
    for (let i = 29; i >= 0; i--) {
      const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - i);
      days.push([dayKey(d.getTime() / 1000), d]);
    }
    // 某天"有数据"只看云端有没有这一天的汇总: 云端记 0 表示那天确实没开车。
    // 本机采样只说明 App 当时开着, 不能用来证明当天开了多少公里, 所以不参与判断。
    // 当天的汇总要过后才生成, 最近一两天显示为"统计中"
    const today = dayKey(Date.now() / 1000);
    const dayName = d => `${d.getMonth() + 1}月${d.getDate()}日`;
    const kmItems = days.map(([k, d]) => {
      const recorded = !!cloudDays[k.replace(/-/g, '')];
      const v = recorded ? (km[k] || 0) : 0;
      return { v, dim: !recorded, label: `${d.getMonth() + 1}/${d.getDate()}`,
        tip: recorded ? `${dayName(d)} · <b>${fmt(v, 1)}</b> km` : `${dayName(d)} · ${k >= today ? '统计中' : '未记录'}` };
    });
    $('dKmTotal').textContent = `共 ${fmt(sum(kmItems, it => it.v), 1)} km`;
    barChart($('kmChart'), kmItems, $('kmTip'));
    // 图下方提示条显示当前选中的那根柱子的数值(默认是最后一根)
    { const c = $('kmChart'); if (c.__sel != null && kmItems[c.__sel]) $('kmTip').innerHTML = kmItems[c.__sel].tip; }

    // 每月里程: 最近 12 个月, 全部来自云端每日汇总(按月累加)
    const monthMap = new Map();
    for (const [k, v] of Object.entries(cloudDays)) {
      if (v && isFinite(v.km)) monthMap.set(k.slice(0, 6), (monthMap.get(k.slice(0, 6)) || 0) + v.km);
    }
    const monItems = [];
    for (let i = 11; i >= 0; i--) {
      const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - i);
      const mk = ymd(d.getTime() / 1000).slice(0, 6);
      const has = monthMap.has(mk), v = has ? monthMap.get(mk) : 0;
      monItems.push({ v, dim: !has, label: `${d.getFullYear() % 100}/${d.getMonth() + 1}`,
        tip: has ? `${d.getFullYear()}年${d.getMonth() + 1}月 · <b>${fmt(v, 1)}</b> km` : `${d.getFullYear()}年${d.getMonth() + 1}月 · 无记录` });
    }
    $('dMonTotal').textContent = `近 12 个月共 ${fmt(sum(monItems, it => it.v), 0)} km`;
    barChart($('monChart'), monItems, $('monTip'));
    // 图下方提示条显示当前选中的那根柱子的数值(默认是最后一根)
    { const c = $('monChart'); if (c.__sel != null && monItems[c.__sel]) $('monTip').innerHTML = monItems[c.__sel].tip; }

    // 每日用电量: 云端每日汇总里的"当日平均能耗(kWh/100km) × 当日里程" = 当天行驶大约用掉的电量。
    // 车辆上报的电量百分比只在 App 打开时才有采样, 新装 App 时几乎为空, 不能用它画走势
    const kwhItems = days.map(([k, d]) => {
      const v = cloudDays[k.replace(/-/g, '')];
      const recorded = !!v;
      const kwh = recorded && isFinite(v.km) ? v.km * (v.kwh100 || 0) / 100 : 0;
      return { v: kwh, dim: !recorded, label: `${d.getMonth() + 1}/${d.getDate()}`,
        tip: recorded ? `${dayName(d)} · 行驶用电约 <b>${fmt(kwh, 1)}</b> kWh` : `${dayName(d)} · ${k >= today ? '统计中' : '未记录'}` };
    });
    barChart($('socChart'), kwhItems, $('socTip'));
    // 图下方提示条显示当前选中的那根柱子的数值(默认是最后一根)
    { const c = $('socChart'); if (c.__sel != null && kwhItems[c.__sel]) $('socTip').innerHTML = kwhItems[c.__sel].tip; }
    $('dSocRange').textContent = '行驶用电 kWh';
    // 标题也改成与内容一致
    const socTitle = $('socChart').closest('.card').previousElementSibling;
    if (socTitle) socTitle.firstElementChild.textContent = '近 30 天行驶用电';
  }

  // ---------- 电价 ----------
  function renderTariffTable() {
    const t = S.settings.tariff;
    $('tariffCard').innerHTML = t.map(([s, e, p]) =>
      `<div class="kv"><span>${p2(s)}:00 – ${p2(e === 24 ? 0 : e)}:00</span><b class="num">${p.toFixed(2)} 元</b></div>`).join('');
  }
  function addTariffRow(s, e, p) {
    const d = document.createElement('div');
    d.className = 'trow';
    d.innerHTML = `<input type="number" min="0" max="24" value="${s}" aria-label="起始小时"><span>至</span><input type="number" min="0" max="24" value="${e}" aria-label="结束小时"><span>点</span><input type="number" min="0" max="9" step="0.01" value="${p}" aria-label="电价"><span>元</span><button class="iconbtn" aria-label="删除时段"><svg viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12"/></svg></button>`;
    d.querySelector('button').addEventListener('click', () => d.remove());
    $('tariffRows').appendChild(d);
  }
  function renderTariffEdit() {
    $('tariffRows').innerHTML = ''; $('tariffErr').textContent = '';
    S.settings.tariff.forEach(r => addTariffRow(...r));
  }
  function saveTariff() {
    const out = [];
    for (const d of $('tariffRows').children) {
      const [a, b, c] = d.querySelectorAll('input');
      const s = +a.value, e = +b.value, p = +c.value;
      if (!(s >= 0 && s <= 24 && e >= 0 && e <= 24 && s !== e && p > 0 && p < 99)) {
        $('tariffErr').textContent = '时段需在 0–24 之间，起止不能相同，电价需大于 0';
        return;
      }
      out.push([s, e, +p.toFixed(2)]);
    }
    if (!out.length) { $('tariffErr').textContent = '至少保留一个时段'; return; }
    S.settings.tariff = out;
    localStorage.setItem('dl:settings', JSON.stringify(S.settings));
    closeSheet('mTariff');
    renderTariffTable();
    toast('电价已保存');
  }

  // 还没有数值的格子(文字正好是 "--")显示成灰色短横, 不像在加载。数值由十多处写入, 所以统一按文字判断,
  // 不在每个写入点维护; 只看文字变化, 不看属性变化, 不会自己触发自己
  const markMissing = () => {
    document.querySelectorAll('.v, .v span, .kv b, .chip, .ptitle span').forEach(el => {
      let own = '';
      for (const n of el.childNodes) if (n.nodeType === 3) own += n.nodeValue;
      el.classList.toggle('missing', own.trim() === '--');
    });
  };
  new MutationObserver(markMissing).observe(document.body, { childList: true, characterData: true, subtree: true });

  init();
})();
