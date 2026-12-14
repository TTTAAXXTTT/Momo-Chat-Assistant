const { contextBridge, ipcRenderer } = require('electron');
const methods = [
  'authorTrial','copyAuthorQQ',
  'overview','detail','saveContact','deleteContact','preview','append','editMessage','memory',
  'profile','saveProfile','feedback','getConfig','saveConfig','testModel','generate','reflect','reminder',
  'knowledge','openSource','readImport','ocr','clip','exportData','clearAll',
  'mobileList','mobileStart','mobileStatus','mobileStop','mobileInject','mobileFixtureState',
  'momoDirectory','momoOpenHistory','momoSuggest','momoSendHistory',
  'momoNearbyList','momoNearbyOpen','momoNearbyGreet','momoNearbyNavigate','momoNearbyAutoGreet','momoNearbyStopAuto'
];
const bridge = Object.fromEntries(methods.map(name => [name, (input) => ipcRenderer.invoke('liaoran:' + name, input)]));
contextBridge.exposeInMainWorld('liaoran', bridge);
