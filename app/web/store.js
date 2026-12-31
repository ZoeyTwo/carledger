/* 本地存储层。
 * token 走原生 EncryptedSharedPreferences (通过 Android.tokenBridge);
 * 业务数据走 localStorage, 全部按 carId 分区, 多车互不干扰。 */
const Store = (() => {
  // 单次采样上限: 只留最近 N 天, 避免 localStorage 无限膨胀
  const KEEP_DAYS = 120;

  function area(carId) { return 'dl:' + carId; }
  function load(carId, key, fallback) {
    try {
      const v = localStorage.getItem(`${area(carId)}:${key}`);
      return v == null ? fallback : JSON.parse(v);
    } catch (e) { return fallback; }
  }
  function save(carId, key, value) {
    try {
      localStorage.setItem(`${area(carId)}:${key}`, JSON.stringify(value));
      return true;
    } catch (e) {
      // 配额满: 丢掉最旧的三分之一采样后重试一次
      if (key === 'samples') {
        const s = value.slice(Math.floor(value.length / 3));
        try { localStorage.setItem(`${area(carId)}:${key}`, JSON.stringify(s)); return true; } catch (e2) { return false; }
      }
      return false;
    }
  }

  // token 与 refreshToken 都走原生加密存储; 不在 App 内运行(浏览器调试)时退回 localStorage
  const hasBridge = () => !!(window.Android && Android.getToken);
  const getToken = () => hasBridge() ? Android.getToken() : (localStorage.getItem('dl:token') || '');
  const setToken = t => {
    if (hasBridge()) return Android.setToken(t) || '';
    if (t) localStorage.setItem('dl:token', t); else localStorage.removeItem('dl:token');
    return '';
  };
  const getRefresh = () => {
    if (window.Android && Android.getRefresh) return Android.getRefresh();
    return localStorage.getItem('dl:refresh') || '';
  };
  const setRefresh = t => {
    if (window.Android && Android.setRefresh) return Android.setRefresh(t) || '';
    if (t) localStorage.setItem('dl:refresh', t); else localStorage.removeItem('dl:refresh');
    return '';
  };
  // 保存一次登录得到的凭证。返回 true 表示三样都写进了本机加密存储;
  // 写不进去时(例如系统密钥库故障)必须让调用方知道, 否则界面显示"登录成功", 下次启动却又要求重新登录。
  const setSession = (token, refresh, member) => {
    const e1 = setToken(token), e2 = refresh ? setRefresh(refresh) : '', e3 = member == null ? '' : setMember(member);
    if (e1 || e2 || e3) console.error('凭证保存失败', e1, e2, e3);
    return !(e1 || e2 || e3);
  };
  // 会员 token: 短信登录直接得到的凭证, 车控凭证过期后续期时要用它
  const getMember = () => {
    if (window.Android && Android.getMember) return Android.getMember();
    return localStorage.getItem('dl:member') || '';
  };
  const setMember = t => {
    if (window.Android && Android.setMember) return Android.setMember(t || '') || '';
    if (t) localStorage.setItem('dl:member', t); else localStorage.removeItem('dl:member');
    return '';
  };
  const clearSession = () => { setToken(''); setRefresh(''); setMember(''); };

  // 深蓝用 255/254/8191 表示"无效", 不是真实读数
  const INVALID = new Set([255, 254, 8191, -1]);
  function valid(v, lo, hi) {
    const f = Number(v);
    if (v == null || !isFinite(f) || INVALID.has(f) || f < lo || f > hi) return null;
    return f;
  }

  // ---- 采样 (每分钟一条, 车醒着才有有效数据) ----
  function addSample(carId, snap, ts) {
    const s = load(carId, 'samples', []);
    const last = s[s.length - 1];
    // 10 秒内重复采样丢弃
    if (last && ts - last.ts < 10) return s;
    s.push({
      ts, lat: valid(snap.lat, -90, 90), lng: valid(snap.lng, -180, 180),
      odo: snap.totalOdometer, soc: valid(snap.remainPower, 0, 100), fuel: snap.remainingFuel,
      // carStatus: 1=上电(含起步前/熄火前), 2=驻车熄火。判"行驶中"必须用它, 只看速度会砍掉行程首尾
      cs: valid(snap.carStatus, 0, 10),
      speed: snap.speed, charge: snap.chargeStatus, batt: snap.chargeDisplayStatus,
      gun: snap.dcDhargeGunConnectionState, mins: snap.chargDeltMins,
      v: snap.totalVoltage, km: snap.remainedPowerMile, temp: snap.vehicleTemperature,
    });
    const cutoff = ts - KEEP_DAYS * 86400;
    const out = s.filter(p => p.ts >= cutoff);
    save(carId, 'samples', out);
    return out;
  }

  return { load, save, getToken, setToken, getRefresh, setRefresh, setSession, clearSession, addSample, getMember, setMember };
})();
