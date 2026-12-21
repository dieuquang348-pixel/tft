(() => {
  'use strict';
  const $ = selector => document.querySelector(selector);
  const statusBox = $('#accessStatus');
  const deviceKey = 'tftx-device-id-v1';
  const secretKey = 'tftx-device-secret-v1';
  const deviceId = localStorage.getItem(deviceKey) || (() => {
    const id = crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16); });
    localStorage.setItem(deviceKey, id);
    return id;
  })();
  const deviceSecret = localStorage.getItem(secretKey) || (() => {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    let binary = ''; bytes.forEach(byte => { binary += String.fromCharCode(byte); });
    const secret = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
    localStorage.setItem(secretKey, secret);
    return secret;
  })();
  let adminToken = '';
  let pollTimer = null;
  $('#deviceCode').textContent = deviceId.toUpperCase();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/service-worker.js').catch(() => {});

  async function request(url, options = {}) {
    const response = await fetch(url, { credentials: 'same-origin', headers: { 'Content-Type': 'application/json', ...(options.headers || {}) }, ...options });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || `Lỗi máy chủ (${response.status})`);
    return result;
  }
  function showStatus(message, state = '') { statusBox.textContent = message; statusBox.dataset.state = state; }
  function setPendingPolling(active) {
    clearInterval(pollTimer);
    if (active) pollTimer = setInterval(checkStatus, 12000);
  }
  async function checkStatus() {
    try {
      const result = await request('/api/access/status', { method: 'POST', body: JSON.stringify({ deviceId, deviceSecret }) });
      if (result.status === 'approved') {
        showStatus('Admin đã duyệt thiết bị này. Bấm nút bên dưới để vào app.', 'approved');
        $('#requestAccess').hidden = true;
        $('#enterApp').hidden = false;
        setPendingPolling(false);
      } else if (result.status === 'pending') {
        showStatus('Yêu cầu đang chờ admin xét duyệt. Trang sẽ tự cập nhật trạng thái.', '');
        $('#requestAccess').hidden = true;
        $('#enterApp').hidden = true;
        setPendingPolling(true);
      } else if (result.status === 'denied') {
        showStatus('Yêu cầu trước chưa được duyệt. Bạn có thể liên hệ admin rồi gửi lại.', 'error');
        $('#requestAccess').hidden = false;
        $('#enterApp').hidden = true;
        setPendingPolling(false);
      } else {
        showStatus('Thiết bị chưa gửi yêu cầu truy cập.');
        $('#requestAccess').hidden = false;
        $('#enterApp').hidden = true;
      }
    } catch (error) {
      showStatus(`Chưa kết nối được máy chủ xác thực: ${error.message}. Cần mở app qua địa chỉ HTTPS đã triển khai.`, 'error');
    }
  }
  $('#copyDeviceCode').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(deviceId.toUpperCase()); showStatus('Đã sao chép mã thiết bị. Gửi mã này cho admin.'); }
    catch { showStatus(`Mã thiết bị: ${deviceId.toUpperCase()}`); }
  });
  $('#requestAccess').addEventListener('click', async () => {
    const button = $('#requestAccess'); button.disabled = true;
    try {
      await request('/api/access/request', { method: 'POST', body: JSON.stringify({ deviceId, deviceSecret, deviceName: $('#deviceName').value.trim() }) });
      await checkStatus();
    } catch (error) { showStatus(error.message, 'error'); }
    finally { button.disabled = false; }
  });
  $('#enterApp').addEventListener('click', async () => {
    const button = $('#enterApp'); button.disabled = true;
    try { await request('/api/access/session', { method: 'POST', body: JSON.stringify({ deviceId, deviceSecret }) }); window.location.assign('/app'); }
    catch (error) { showStatus(error.message, 'error'); button.disabled = false; }
  });
  $('#toggleAdmin').addEventListener('click', () => { const panel = $('#adminPanel'); panel.hidden = !panel.hidden; $('#toggleAdmin span').textContent = panel.hidden ? '＋' : '−'; });
  function renderAdminDevices(devices) {
    const root = $('#adminRequests'); root.replaceChildren();
    if (!devices.length) { root.textContent = 'Chưa có yêu cầu thiết bị.'; return; }
    devices.forEach(device => {
      const card = document.createElement('article'); card.className = 'admin-request';
      const top = document.createElement('div'); top.className = 'admin-request-top';
      const name = document.createElement('b'); name.textContent = device.deviceName || 'Thiết bị chưa đặt tên';
      const state = document.createElement('span'); state.textContent = device.status === 'approved' ? 'ĐÃ DUYỆT' : device.status === 'denied' ? 'TỪ CHỐI' : 'CHỜ DUYỆT';
      top.append(name, state);
      const code = document.createElement('code'); code.textContent = device.deviceId;
      const date = document.createElement('small'); date.textContent = `Gửi lúc ${new Date(device.requestedAt).toLocaleString('vi-VN')}`;
      const actions = document.createElement('div'); actions.className = 'admin-request-actions';
      const approve = document.createElement('button'); approve.className = 'approve'; approve.textContent = device.status === 'approved' ? 'Đã cấp quyền' : 'Duyệt thiết bị'; approve.disabled = device.status === 'approved'; approve.addEventListener('click', () => decide(device.deviceId, 'approved'));
      const deny = document.createElement('button'); deny.className = 'deny'; deny.textContent = device.status === 'denied' ? 'Đã thu hồi' : 'Từ chối / thu hồi'; deny.disabled = device.status === 'denied'; deny.addEventListener('click', () => decide(device.deviceId, 'denied'));
      actions.append(approve, deny); card.append(top, code, date, actions); root.append(card);
    });
  }
  async function loadAdminDevices() {
    const result = await request('/api/admin/devices', { method: 'GET', headers: { Authorization: `Bearer ${adminToken}` } });
    renderAdminDevices(result.devices);
  }
  async function decide(id, status) {
    try {
      await request('/api/admin/decision', { method: 'POST', headers: { Authorization: `Bearer ${adminToken}` }, body: JSON.stringify({ deviceId: id, status }) });
      $('#adminStatus').textContent = status === 'approved' ? 'Đã duyệt thiết bị.' : 'Đã từ chối hoặc thu hồi thiết bị.';
      await loadAdminDevices();
      await checkStatus();
    } catch (error) { $('#adminStatus').textContent = error.message; }
  }
  $('#adminLogin').addEventListener('click', async () => {
    const key = $('#adminKey').value;
    if (!key) { $('#adminStatus').textContent = 'Nhập khoá quản trị trước.'; return; }
    try {
      const result = await request('/api/admin/login', { method: 'POST', body: JSON.stringify({ key }) });
      adminToken = result.token; $('#adminKey').value = ''; $('#adminStatus').textContent = 'Đã đăng nhập quản trị.'; $('#reloadRequests').hidden = false;
      await loadAdminDevices();
    } catch (error) { $('#adminStatus').textContent = error.message; }
  });
  $('#reloadRequests').addEventListener('click', () => loadAdminDevices().catch(error => { $('#adminStatus').textContent = error.message; }));
  checkStatus();
})();
