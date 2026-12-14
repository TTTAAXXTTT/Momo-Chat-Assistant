const uiFailures = new Set([
  'screen_mismatch','nearby_screen','nearby_layout','nearby_overlay','nearby_refresh',
  'android_unavailable','bridge_failure','android_bridge_timeout','element_unavailable',
  'keyboard_busy','send_control_missing','draft_unverified','directory_partial',
  'launch_failed','messages_unverified','nearby_profile_loading'
]);

function canRecoverMomo(error) {
  return error?.uncertain === true || uiFailures.has(error?.code);
}

function isMomoDeviceDisconnected(error) {
  return error?.code === 'device_not_authorized' && error.uncertain !== true;
}

async function restartMomo(runtime,device,tab) {
  await runtime.bridge({op:'momo',action:'restart',device,tab});
}

class MomoRecovery {
  constructor(runtime,device,tab) {
    this.runtime = runtime;
    this.device = device;
    this.tab = tab;
    this.attempts = 0;
  }
  reset() { this.attempts = 0; }
  async restart({stopped,pause,step},reason) {
    while (!stopped()) {
      if (isMomoDeviceDisconnected(reason)) {
        step('安卓连接已中断，正在等待原设备通过 USB 重新连接并授权');
        await pause(2500);
      } else if (this.attempts) {
        step('正在等待陌陌恢复，稍后重试。' + reason.message);
        await pause(2000 * 2 ** Math.min(this.attempts - 1,3));
      }
      if (stopped()) break;
      step('正在重新打开陌陌并核对' + (this.tab === 'home' ? '附近列表' : '消息页'));
      try {
        await restartMomo(this.runtime,this.device,this.tab);
        this.attempts++;
        return !stopped();
      } catch (error) {
        if (!isMomoDeviceDisconnected(error)) {
          if (!canRecoverMomo(error)) throw error;
          this.attempts++;
        }
        reason = error;
      }
    }
    return false;
  }
}

module.exports = {canRecoverMomo,isMomoDeviceDisconnected,restartMomo,MomoRecovery};
