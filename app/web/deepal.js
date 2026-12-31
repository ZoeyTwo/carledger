/* 深蓝云端协议层（国内版, cy-m 域名）
 * 全部接口 2026-12-29 实测。只依赖一个 token, 不需要签名头, 只需 vcs-app-id。
 * 注意各接口的 HTTP 方法不能弄错: car/data 必须 POST, security/key 必须 GET。 */
const Deepal = (() => {
  const CY = 'https://cy-m.shenlanche.com.cn';
  const EV = 'https://evapp.deepal.com.cn/evapp/api/user/drivingreport';
  const H = { 'vcs-app-id': 'changanEV' };
  // 深蓝 App 内置的 RSA 公钥: 登录时用它加密本地的会话 ID, 作为必填参数 sessionKey
  const LOGIN_PUBKEY = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAtBA64g3GUwh8gAtGzanHZsWlWpsyV50a0L/D7MLRgCzWNnMicoulzpFnlz8/JAvm/xF+LHubGgMRsR3DA39ZbxoigKDsCxJOm2Ymccuasm18i0ZFgxLCbhN93Vomf7nvliWNVCd0kp4I9uWK8Logurt8TwL0XVbl/v0xVS9ML12W/Aw10JwVfRyF6Si9t0lKa/RsgnREIO6mabBdekwG20Hq5yRNjGkGKDDixHx1XE5VJ0MV4av/Toy/xgkeHgJTV6gO3DFghFxeGM6uegDe9M8XgbeXvC9U3Jnxcc5nAHxXwChOj0+FEKz6bBONEECrz/jGDEs073xL4INyyQeEjQIDAQAB';

  async function call(url, method = 'GET') {
    try {
      const r = await fetch(url, {
        method,
        headers: H,
        // POST 需要带个体, 否则部分网关判为非法请求
        body: method === 'POST' ? '' : undefined,
        cache: 'no-store',
      });
      const text = await r.text();
      try { return JSON.parse(text); } catch (e) { return { code: -1, msg: text.slice(0, 120) }; }
    } catch (e) {
      // 断网 / DNS 失败等: fetch 直接抛异常
      return { code: -1, msg: '网络连接失败' };
    }
  }
  const qs = o => Object.entries(o).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');

  // ---- 车辆 ----
  const cars = token => call(`${CY}/app2/api/user/cars?${qs({ token, type: 1 })}`);
  const carData = (token, carId) => call(`${CY}/app2/api/car/data?${qs({ token, carId, keys: '*' })}`, 'POST');
  const carDetail = (token, carId) => call(`${CY}/app2/api/v3/car/detail?${qs({ token, carId })}`);

  // ---- 行驶报告 (需 Referer) ----
  async function report(path, token, params) {
    const r = await fetch(`${EV}/${path}?${qs(params)}`, {
      headers: { ...H, token, Referer: 'https://car-report.deepal.com.cn/' }, cache: 'no-store',
    });
    try { return await r.json(); } catch (e) { return { code: -1 }; }
  }
  const dayTrend = (token, month) => report('getDayTrend', token, { month });   // month=YYYYMM
  const dailyReport = (token, day) => report('getDailyReport', token, { day });  // day=YYYYMMDD

  // ---- 短信登录(与深蓝官方 App 相同的三个接口) ----
  // 这三个接口都在深蓝 app-api 网关上, 请求体需要加密(AES), 且该网关不放行本页面的来源。
  // 所以在 App 里全部交给原生层代发并加解密: 页面只给出接口名和明文参数(见 MainActivity 的 NativeHttp)。
  // 这套接口的响应是 {success, code, message, data}, 与车况接口的 {code, msg, data} 不同。
  // 注意这套接口的 code 多数是字符串(如 "11011"), 比较时要转成字符串。
  async function secure(name, body) {
    let text;
    if (!(window.NativeHttp && typeof window.NativeHttp.call === 'function')) {
      // 浏览器预览时没有原生层, 无法加密, 也不该绕过: 直接报告不可用
      return { success: false, code: -1, message: '登录功能只能在 App 内使用', netFail: true };
    }
    text = window.NativeHttp.call(name, JSON.stringify(body));   // 原生层代发, 返回已解密的明文响应
    let d;
    try { d = JSON.parse(text); } catch (e) { d = { success: false, code: -1, message: String(text).slice(0, 120), netFail: true }; }
    // 记录每次请求的原始响应(最多保留最近 20 条), 供排查登录问题。验证码和凭证打码
    try {
      const k = 'dl:netlog', log = JSON.parse(localStorage.getItem(k) || '[]');
      const mask = o => { const c = Object.assign({}, o); for (const k2 of ['verifyCode', 'captchaTicket', 'sessionKey', 'token']) if (c[k2]) c[k2] = '***'; return c; };
      log.push({ t: Date.now(), name, req: mask(body), resp: String(text).slice(0, 1500) });
      while (log.length > 20) log.shift();
      localStorage.setItem(k, JSON.stringify(log));
    } catch (e) { /* 记录失败不影响请求 */ }
    // 原生层发不出请求(断网、超时)时返回 code -1, 标记为网络问题, 调用方据此不把它当成凭证失效
    if (d && String(d.code) === '-1') d.netFail = true;
    return d;
  }

  // 腾讯人机验证的验证码 ID(由深蓝接口下发, 用于弹出滑块/点选验证)
  async function captchaId() {
    const d = await secure('captchaId', { sceneCode: 'login' });
    const id = d && d.data && d.data.captchaId;
    return id ? { ok: true, id: String(id) } : { ok: false, msg: (d && d.message) || '获取验证码 ID 失败' };
  }

  // 发送登录短信。ticket/randstr 是用户完成腾讯人机验证后得到的凭证, 服务端强制要求。
  // 调用方负责: 只在用户完成人机验证后调用, 并做倒计时。
  async function sendLoginSms(mobile, ticket, randstr) {
    // sceneCode 是场景编码, 服务端强制校验(缺失或无效时报"场景编码不能为空")。取值 loginNew 来自官方 App
    // LoginViewModel 的发码方法(该方法体被加固掏空, 是从运行中的官方 App 内存里恢复后读到的); 界面里看到的 login_phone 只是页面来源标记, 不能用。
    const d = await secure('sendSms', { mobile, captchaRandstr: randstr || '', captchaTicket: ticket || '', sceneCode: 'loginNew' });
    if (d && d.success) return { ok: true };
    return { ok: false, code: d && d.code, msg: (d && (d.msg || d.message)) || '发送失败' };
  }

  // 本机设备的标识, 首次需要时生成并一直沿用
  function deviceId() {
    let id = localStorage.getItem('dl:deviceId');
    if (!id) {
      id = (crypto.randomUUID && crypto.randomUUID()) || `xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx`.replace(/[xy]/g, c => {
        const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
      });
      localStorage.setItem('dl:deviceId', id);
    }
    return id;
  }

  // 用短信验证码登录。sessionKey 和 deviceId 由原生层填入(与请求头签名用同一个会话 ID), 页面只传业务字段。
  // 成功时返回 {ok, token, refreshToken}
  async function login(mobile, verifyCode) {
    const d = await secure('login', { mobile, verifyCode, isNeedSixVCode: 1 });
    if (!(d && d.success && d.data && d.data.token)) {
      return { ok: false, code: d && d.code, msg: (d && (d.message || d.msg)) || '登录失败' };
    }
    // 登录得到的是会员系统的 token, 车况/控车接口用的是另一套"车控凭证"(cacToken), 需要再换取一次。
    // 这一步与官方 App 登录后的做法相同(官方 CacTokenUseCase.fetchCacToken)。
    const c = await secure('cacToken', { token: d.data.token });
    const cac = c && c.data && c.data.cacToken;
    if (!cac) {
      return { ok: false, code: c && c.code, msg: '登录成功, 但获取车辆凭证失败' + (c && c.msg ? '：' + c.msg : '') };
    }
    return { ok: true, token: cac, refreshToken: (c.data && c.data.refreshToken) || '', memberToken: d.data.token };
  }

  // 车控凭证过期后换新的。车控凭证有效期 1 小时(expiresIn: 3600)。
  // 做法与登录后的那一步相同: 用会员凭证重新调一次 cacToken 接口, 换到新的车控凭证和新的 refreshToken。
  // (官方 App 另有一个 refreshCacToken 续期接口, 但实测在登录 1 小时后调用它一律返回 420 签名验证失败, 所以不依赖它。
  //  会员凭证有效期明显长于 1 小时, 2026-12-30 实测登录 66 分钟后仍能正常换取。)
  // 成功时返回 {ok, token, refreshToken}; 网络失败时带 netFail
  async function renewToken(refresh, memberToken) {
    if (!memberToken) return { ok: false, msg: '没有可用于续期的凭证' };
    const d = await secure('cacToken', { token: memberToken });
    const t = d && d.data && d.data.cacToken;
    if (d && String(d.code) === '200' && t) {
      return { ok: true, token: t, refreshToken: d.data.refreshToken || refresh || '' };
    }
    return { ok: false, code: d && d.code, msg: (d && (d.msg || d.message)) || '续期失败', netFail: !!(d && d.netFail) };
  }

  // ---- 行驶报告(云端历史) ----
  // 这组接口在另一个域名(evapp), 页面直接请求会被跨域策略拦下, 所以和登录接口一样由原生层代发。
  // 明文 GET, 车控凭证放在 token 请求头, 还需 Referer。响应是 {code:200, data}, 与车况接口同为数字型 code。
  // 注意: 这里只在原生层有 report 方法时可用(旧版原生层没有)。
  async function report(name, token, carId, params) {
    if (!(window.NativeHttp && typeof window.NativeHttp.report === 'function')) {
      return { code: -1, msg: '需要更新 App 才能同步历史', netFail: true };
    }
    const text = window.NativeHttp.report(name, JSON.stringify({ token, carId, ...params }));
    let d;
    try { d = JSON.parse(text); } catch (e) { d = { code: -1, msg: '返回内容无法解析', netFail: true }; }
    if (d && String(d.code) === '-1') d.netFail = (d.msg || '').includes('网络');
    return d;
  }
  // 某月的每日里程汇总。返回 {ok, days: {YYYYMMDD: {km, oilKm, hours, kwh100, oil100, speed}}}
  async function monthDays(token, carId, month) {
    const d = await report('dayTrend', token, carId, { month });
    if (!d || d.code !== 200 || !d.data) return { ok: false, code: d && d.code, msg: (d && d.msg) || '', netFail: !!(d && d.netFail) };
    const days = {};
    for (const [k, v] of Object.entries(d.data)) {
      if (!v || typeof v !== 'object') continue;
      const km = Number(v.dayTotalMileage);
      days[k] = { km: isFinite(km) ? km : 0, hours: Number(v.dayDriverTime) || 0, kwh100: Number(v.dayAveragePowerConsumption) || 0,
        oil100: Number(v.dayAverageFuelConsumption) || 0, speed: Number(v.dayDriveAverageSpeed) || 0, trips: Number(v.tripSize) || 0,
        oilKm: Number(v.dayPureOilMileage) || 0 };   // 烧油行驶的里程(纯电车型恒为 0)
    }
    return { ok: true, days };
  }
  // 某一天的行程明细。返回 {ok, trips: [{start, end, km, hours, speed, maxSpeed, kwh100, oil100}]}(时间为 Unix 秒)
  async function dayTrips(token, carId, day) {
    const d = await report('dailyReport', token, carId, { day });
    if (!d || d.code !== 200 || !d.data) return { ok: false, code: d && d.code, msg: (d && d.msg) || '', netFail: !!(d && d.netFail) };
    const cn = s => Date.parse(String(s).replace(' ', 'T') + '+08:00') / 1000;   // 云端时间为北京时间
    const trips = [];
    for (const v of (Array.isArray(d.data.tripDataVoList) ? d.data.tripDataVoList : [])) {
      if (!v) continue;
      const start = cn(v.tripDriveStartTime), end = cn(v.tripDriveEndTime), km = Number(v.tripTotalMileage);
      if (!isFinite(start) || !isFinite(end)) continue;
      trips.push({ start, end, km: isFinite(km) ? km : 0, hours: Number(v.tripTime) || 0, speed: Number(v.tripDriveAverageSpeed) || 0,
        maxSpeed: Number(v.tripDriveMaximumSpeed) || 0, kwh100: Number(v.tripDriveAveragePowerConsumption) || 0,
        oil100: Number(v.tripDriveAverageFuelConsumption) || 0 });
    }
    trips.sort((a, b) => a.start - b.start);
    return { ok: true, trips };
  }

  // ---- 充电报告(云端) ----
  // 最近一个月的充电明细: 每次充电的起止时间、时长、电量、类型。深蓝只提供最近一个月的明细, 更早的要靠 App 定期同步留存。
  // 返回 {ok, month, count, kwh, hours, list: [{start, end, hours, kwh, type}]}(时间为 Unix 秒)
  async function chargeMonth(token, carId) {
    const d = await report('chargeMonth', token, carId, {});
    if (!d || d.code !== 200 || !d.data) return { ok: false, code: d && d.code, msg: (d && d.msg) || (d && d.message) || '', netFail: !!(d && d.netFail) };
    const cn = s => Date.parse(String(s).replace(' ', 'T') + '+08:00') / 1000;
    const list = [];
    for (const v of (Array.isArray(d.data.tripVos) ? d.data.tripVos : [])) {
      if (!v) continue;
      const start = cn(v.chargingTripStartTime), end = cn(v.chargingTripEndTime);
      if (!isFinite(start) || !isFinite(end)) continue;
      list.push({ start, end, hours: Number(v.chargingTime) || 0, kwh: Number(v.chargingEng) || 0, type: String(v.chargingType == null ? '' : v.chargingType) });
    }
    list.sort((a, b) => a.start - b.start);
    return { ok: true, month: d.data.dataMonth, list };
  }

  // 有充电记录的年份。官方 App"充电记录"页面右上角的年份选择用的就是它。返回 {ok, years: ["2026", "2025"]}
  async function chargeYears(token, carId, vin) {
    const d = await report('chargeYears', token, carId, vin ? { vin } : {});
    const list = d && d.data && Array.isArray(d.data.monthOrYearList) ? d.data.monthOrYearList : null;
    if (!d || d.code !== 200 || !list) return { ok: false, code: d && d.code, msg: (d && (d.msg || d.message)) || '', netFail: !!(d && d.netFail) };
    return { ok: true, years: list.map(String) };
  }

  // 某一年的充电记录(官方 App"充电记录"页面按年查看的同一份数据): 每月汇总, 以及每月里每一天的充电量与时长。
  // 这是云端保存的全部历史; 逐次的起止时间只有最近一个月有(见 chargeMonth)。
  // 返回 {ok, year, kwh, hours, count, months: [{m: "202512", kwh, hours, days: [{d: "20251231", kwh, hours}]}]}
  async function chargeYear(token, carId, year, vin) {
    const d = await report('chargeYear', token, carId, vin ? { year: String(year), vin } : { year: String(year) });
    if (!d || d.code !== 200 || !d.data || !Array.isArray(d.data.monthWithDayList)) return { ok: false, code: d && d.code, msg: (d && (d.msg || d.message)) || '', netFail: !!(d && d.netFail) };
    const x = d.data;
    const months = x.monthWithDayList.filter(Boolean).map(mo => ({
      m: String(mo.dataMonth || ''), kwh: Number(mo.monthChargingEng) || 0, hours: Number(mo.monthChargingTime) || 0,
      days: (Array.isArray(mo.chargingDays) ? mo.chargingDays : []).filter(Boolean).map(dy => ({ d: String(dy.dataDt || ''), kwh: Number(dy.dayChargingEng) || 0, hours: Number(dy.dayChargingTime) || 0 })),
    })).sort((a, b) => a.m.localeCompare(b.m));
    return { ok: true, year: String(x.dataYear || year), kwh: Number(x.yearChargingEng) || 0, hours: Number(x.yearChargingTime) || 0,
      count: Number(x.yearChargingCount) || 0, months };
  }

  // ---- 电池状况(云端) ----
  // 官方 App"电池管理"页用的同一个接口: 综合评级 + 各项诊断 + 用车建议。在车况域名(cy-m)上, 由原生层代发。
  // 返回 {ok, grade, items: [{name, value}], advice} (items 顺序与官方页面一致)
  const BATT_ITEMS = [['batteryVoltage', '电池电压'], ['batteryTemperature', '电池温度'], ['batteryInsulation', '电池绝缘'], ['batteryDiagnosis', '电池诊断'], ['otherFaults', '其他故障']];
  async function batteryStatus(token, carId) {
    const d = await report('batteryStatus', token, carId, {});
    if (!d || d.code !== 200 || !d.data) return { ok: false, code: d && d.code, msg: (d && (d.msg || d.message)) || '', netFail: !!(d && d.netFail) };
    return { ok: true, grade: String(d.data.batteryStatus || ''), advice: String(d.data.advice || ''),
      items: BATT_ITEMS.map(([k, name]) => ({ name, value: String(d.data[k] == null ? '' : d.data[k]) })) };
  }

  return { cars, carData, carDetail, dayTrend, dailyReport,
    captchaId, sendLoginSms, login, renewToken, monthDays, dayTrips, chargeMonth, chargeYears, chargeYear, batteryStatus };
})();
