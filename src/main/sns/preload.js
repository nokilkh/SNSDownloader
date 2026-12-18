const {contextBridge,ipcRenderer}=require('electron');
const channels=new Set(['state','retry-save','retry-index','save-account','remove-account','start','backup-post','control','folder','library','library-query','library-detail','library-selection','library-cancel-selection','delete-posts','login','check-login',
  'paste-x-login','cancel-x-check','clear-login','language','source','reveal','copy','copy-text']);
contextBridge.exposeInMainWorld('sns',{
  invoke:(name,...args)=>{
    if(!channels.has(name))throw new Error('Unknown operation');
    if(name==='reveal' && (args.length!==1 || typeof args[0]!=='string' ||
      !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/.test(args[0])))throw Error('invalid-path');
    return ipcRenderer.invoke('sns:'+name,...args);
  },
  onDeleteProgress:callback=>ipcRenderer.on('sns:delete-progress',(_event,value)=>callback(value)),
  onChange:callback=>ipcRenderer.on('sns:change',()=>callback())
});
