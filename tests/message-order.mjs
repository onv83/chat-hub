import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import rendererCore from './renderer-core.cjs';
const {loadRendererCore, rendererSourceWithGuests}=rendererCore;
const src=rendererSourceWithGuests();
function fn(n){
 const m=new RegExp('(?:async )?function '+n+'\\s*\\([^)]*\\)\\s*\\{').exec(src);
 if(!m)return '';
 let depth=0;
 for(let i=m.index+m[0].length-1;i<src.length;i++){
  if(src[i]==='{')depth++;
  else if(src[i]==='}'&&--depth===0)return src.slice(m.index,i+1);
 }
 return '';
}
const at=(day,h=12,m=0)=>new Date(2026,10,day,h,m).getTime();
const now=at(12,9);
function harness(service){
 class Clock extends Date{constructor(...args){super(...(args.length?args:[now]))}static now(){return now}}
 const pins=['older','newer'].map(id=>({id,serviceId:service,url:'https://fixture.invalid/'+id}));
 const state={cfg:{services:[{id:service}],pinned:pins},svcViews:{},pinViews:{}};
 for(const k of ['pinAvatars','unreadTotals','unreadTotalsAt','unreadBaseC','unreadBaseM','prevUnread','rankAct','lastMsgAt','lastMsgText','lastMsgPreview','liveAct','tgPeerOf'])state[k]={};
 state.lastMsgAt={older:at(11,15),newer:at(11,22,21)};
 state.lastMsgText={older:'11.11 15:00',newer:'11.11 22:21'};
 let observations=pins.map(p=>({id:p.id,found:true,time:'вчера',count:0,mentions:0}));
 state.svcViews[service]={isConnected:true,addEventListener(){},executeJavaScript:async source=>{new vm.Script(source);return JSON.stringify({favs:observations,svcTotals:{total:0,mentions:0}})}};
 const ctx=vm.createContext({state,Date:Clock,console,setTimeout,clearTimeout,document:{querySelector(){return null}},favoritesOf:()=>state.cfg.pinned,svcViewFor:()=>state.svcViews[service],updateBadge(){},updateBadge2(){},renderChatList(){},scheduleActSave(){},mmTabCounts:async()=>{},mmLastPosts:async()=>{},tgSearchResolve:async()=>null,__chatHubGrabAvatar:function(){},formatMaxPreview:function(){},UNREAD_EXTRACTORS:{[service]:function(){}}});
 loadRendererCore(ctx,['favorites.js']);
 for(const n of ['__chatHubScanRows','__chatHubBoundedAvatar','tabBadgeTotal','runUnreadJob','unreadViewState','unreadGuestCall','pollUnread','pollUnreadService','refreshUnreadPresentation','unreadDeltaFor','shouldBumpLiveAct','shouldMergeDomTime','parseChatTime','fmtChatWhen','sortFavoritesByActivity','mergeLastMessageTime','activitySnapshot','ensureKeys','restorePreviewAuthor'])vm.runInContext(fn(n),ctx);
 return {ctx,state,set(rows){observations=rows}};
}
for(const service of ['mm','tg','max','ydx'])test(service+': midnight order and verified provenance survive restart and missing/day-only refresh',async()=>{
 const h=harness(service);h.ctx.tgScrollDone=false;
 h.ctx.mergeLastMessageTime('older',{at:at(11,23,59),dayOnly:false,source:'fixture-metadata',serviceId:service,canonicalUrl:h.state.cfg.pinned[0].url,accountId:'1',peerId:'22',messageId:'42'});
 h.ctx.mergeLastMessageTime('newer',{at:at(12,0,1),dayOnly:false,source:'fixture-metadata',serviceId:service,canonicalUrl:h.state.cfg.pinned[1].url,accountId:'1',peerId:'33',messageId:'43'});
 const saved=JSON.parse(JSON.stringify(h.ctx.activitySnapshot()));
 const r=harness(service);Object.assign(r.state.cfg,{activity:saved,actReset1:true,actReset2:true,actReset3:true,actReset4:true,actReset5:true});r.ctx.ensureKeys(r.state.cfg);
 r.set([{id:'older',found:true,time:'вчера',count:0},{id:'newer',found:false,time:'вчера',count:0}]);await r.ctx.pollUnread();
 assert.equal(r.state.lastMsgAt.older,at(11,23,59));assert.equal(r.state.lastMsgAt.newer,at(12,0,1));
 assert.equal(r.state.lastMsgSource.older.messageId,'42');assert.equal(r.state.lastMsgSource.newer.messageId,'43');
 assert.deepEqual(r.state.cfg.pinned.map(p=>p.id),['newer','older']);
});
for(const service of ['mm','tg','max','ydx'])test(service+': precise new clock advances activity; absent/invalid observations do not',async()=>{
 const h=harness(service);h.set([{id:'newer',found:true,time:'08:45',count:1}]);await h.ctx.pollUnread();
 assert.equal(h.state.lastMsgAt.newer,at(12,8,45));assert.equal(h.state.lastMsgDayOnly.newer,false);
 h.set([{id:'newer',found:false,time:'09:00',count:0}]);await h.ctx.pollUnread();
 assert.equal(h.state.lastMsgAt.newer,at(12,8,45));
 h.set([{id:'newer',found:true,time:'invalid',count:0}]);await h.ctx.pollUnread();
 assert.equal(h.state.lastMsgAt.newer,at(12,8,45));
 h.state.cfg.pinned.find(p=>p.id==='older').priority=true;h.ctx.sortFavoritesByActivity();
 assert.equal(h.state.cfg.pinned[0].id,'older','explicit priority still takes precedence');
});
for(const service of ['mm','tg','max','ydx'])test(service+': precision survives activity round-trip; sort ignores stale click/detection liveAct',()=>{
 const h=harness(service);h.ctx.mergeLastMessageTime('newer',{at:at(12),dayOnly:true});
 h.ctx.tgScrollDone=false;
 const saved=h.ctx.activitySnapshot();assert.equal(saved.lastMsgDayOnly?.newer,true);
 const restored=harness(service);Object.assign(restored.state.cfg,{activity:saved,actReset1:true,actReset2:true,actReset3:true,actReset4:true,actReset5:true});
 restored.ctx.ensureKeys(restored.state.cfg);assert.equal(restored.state.lastMsgDayOnly?.newer,true);
 restored.state.liveAct.older=at(13,23);restored.ctx.sortFavoritesByActivity();
 assert.equal(restored.state.cfg.pinned[0].id,'newer');
});
for(const service of ['mm','tg','max','ydx'])test(service+': changed calendar day stays imprecise and accepts earlier-than-noon exact metadata',async()=>{
 const h=harness(service);h.state.lastMsgAt.newer=at(10,22);
 h.set([{id:'newer',found:true,time:'вчера',count:0}]);await h.ctx.pollUnread();
 assert.equal(h.state.lastMsgAt.newer,at(11));
 assert.equal(h.state.lastMsgDayOnly?.newer,true);
 h.ctx.mergeLastMessageTime('newer',{at:at(11,8),dayOnly:false});
 assert.equal(h.state.lastMsgAt.newer,at(11,8));assert.equal(h.state.lastMsgDayOnly.newer,false);
 h.ctx.mergeLastMessageTime('newer',{at:at(11,19),dayOnly:false});
 assert.equal(h.state.lastMsgAt.newer,at(11,19));
 h.ctx.mergeLastMessageTime('newer',{at:at(10,23),dayOnly:false});
 assert.equal(h.state.lastMsgAt.newer,at(11,19),'stale prior day cannot regress activity');
});
for(const service of ['mm','tg','max','ydx'])test(service+': date-only yesterday cannot erase known precise ordering',async()=>{
 const h=harness(service);await h.ctx.pollUnread();
 assert.equal(h.state.lastMsgAt.newer,at(11,22,21));
 assert.equal(h.state.lastMsgAt.older,at(11,15));
 assert.deepEqual(h.state.cfg.pinned.map(p=>p.id),['newer','older']);
});

test('ydx: изменение только времени сообщения (счётчики 0) двигает порядок после опроса', async () => {
  const h = harness('ydx');
  const url = id => h.state.cfg.pinned.find(p => p.id === id).url;
  h.state.lastMsgAt = { older: at(11, 15), newer: at(11, 22, 21) };
  h.set([
    { id: 'newer', found: true, count: 0, mentions: 0, time: null,
      messageTime: { source: 'telemost-row-date', dayOnly: false, canonicalUrl: url('newer'), at: at(12, 8, 30) } },
    { id: 'older', found: true, count: 0, mentions: 0, time: null,
      messageTime: { source: 'telemost-row-date', dayOnly: false, canonicalUrl: url('older'), at: at(12, 8, 45) } }
  ]);
  await h.ctx.pollUnread();
  // Счётчики не менялись (0/0), но время последнего сообщения у «older» стало
  // новее — P2-08 обязан пересортировать список, а не только перекрасить строки.
  assert.equal(h.state.lastMsgAt.older, at(12, 8, 45));
  assert.equal(h.state.unreadTotals.older.c, 0);
  assert.equal(h.state.unreadTotals.newer.c, 0);
  assert.deepEqual(h.state.cfg.pinned.map(p => p.id), ['older', 'newer']);
});

test('startup sorts restored Telegram activity before the first background poll',async()=>{
 const cfg={services:[],pinned:[
   {id:'older',serviceId:'tg',url:'https://fixture.invalid/#1'},
   {id:'newer',serviceId:'tg',url:'https://fixture.invalid/#2'}
 ],activity:{lastMsgAt:{older:at(11,15),newer:at(12,8,45)}},actReset1:true,actReset2:true,actReset3:true,actReset4:true,actReset5:true};
 const state={cfg:null,activePinId:'',activityRestored:false,svcViews:{},pinViews:{},rankAct:{},pinAvatars:{},
   lastMsgAt:{},lastMsgDayOnly:{},lastMsgSource:{},lastMsgText:{},lastMsgPreview:{},msgAuth:{},liveAct:{},tgPeerOf:{},prevUnread:{},
   unreadBaseC:{},unreadBaseM:{},unreadTotals:{},unreadTotalsAt:{},unreadDots:{},svcTabTotals:{}};
 let rendered=0;
 const ctx=vm.createContext({state,Date,console:{log(){}},tgScrollDone:false,
   window:{hub:{getConfig:async()=>cfg,saveConfig:async()=>{}}},
   document:{querySelector(){return null},getElementById(){return null},addEventListener(){}},
   setInterval(){return 0},setTimeout(){return 0},clearTimeout(){},
   buildTabs(){},applyTheme(){},applyLayout(){},applyBadgeVisibility(){},applyFavouriteDensity(){},refreshTabIcons(){},refreshUnreadPresentation(){},activateTab(){},initListSplitter(){},scheduleUnreadPolling(){},
   renderChatList(){rendered++}});
 loadRendererCore(ctx,['favorites.js']);
 for(const n of ['cloneConfigForSave','configValuesEqual','configPatchAgainst','queueConfigSave','saveConfig','restorePreviewAuthor','ensureKeys','sortFavoritesByActivity','initServiceOpenListener','init'])vm.runInContext(fn(n),ctx);
 vm.runInContext('const UNREAD_POLL_BASE_MS = 5000', ctx);
 await ctx.init();
 assert.deepEqual(state.cfg.pinned.map(p=>p.id),['newer','older']);
 assert.equal(rendered,1);
 });
 test('future cached activity cannot outrank a confirmed message from today',()=>{
 const clock=at(16,16,42);
 class Clock extends Date{constructor(...args){super(...(args.length?args:[clock]))}static now(){return clock}}
 const state={cfg:{pinned:[{id:'future'},{id:'today'}]},lastMsgAt:{future:at(16,18,6),today:at(16,16,33)},rankAct:{}};
 const ctx=vm.createContext({state,Date:Clock,renderChatList(){}});
 loadRendererCore(ctx,['favorites.js']);
 vm.runInContext(fn('sortFavoritesByActivity'),ctx);
 ctx.sortFavoritesByActivity();
 assert.deepEqual(state.cfg.pinned.map(p=>p.id),['today','future']);
 });
 test('Telegram compact time from a pin view is not accepted as sort activity',()=>{
 const ctx=vm.createContext({});
 vm.runInContext(fn('shouldMergeDomTime'),ctx);
 assert.equal(ctx.shouldMergeDomTime('tg',{found:true,time:'18:06',timeView:'pin-view'}),false);
 assert.equal(ctx.shouldMergeDomTime('tg',{found:true,time:'18:06',timeView:'service-list'}),true);
 });
 test('startup clears an impossible saved future activity timestamp',()=>{
 const clock=at(16,16,42);
 class Clock extends Date{constructor(...args){super(...(args.length?args:[clock]))}static now(){return clock}}
 const cfg={services:[],pinned:[{id:'future',serviceId:'tg'}],activity:{lastMsgAt:{future:at(16,18,6)},lastMsgText:{future:'16.11 18:06'},lastMsgDayOnly:{future:false}},actReset1:true,actReset2:true,actReset3:true,actReset4:true,actReset5:true};
 const state={cfg:cfg,activityRestored:false,svcViews:{},pinViews:{},rankAct:{},pinAvatars:{},lastMsgAt:{},lastMsgDayOnly:{},lastMsgSource:{},lastMsgText:{},lastMsgPreview:{},msgAuth:{},liveAct:{},tgPeerOf:{},prevUnread:{},unreadBaseC:{},unreadBaseM:{},unreadTotals:{},unreadTotalsAt:{},unreadDots:{},svcTabTotals:{}};
 const ctx=vm.createContext({state,Date:Clock,console:{log(){}},tgScrollDone:false,window:{hub:{saveConfig:async()=>{}}}});
 for(const n of ['restorePreviewAuthor','ensureKeys'])vm.runInContext(fn(n),ctx);
 ctx.ensureKeys(cfg);
 assert.equal(state.lastMsgAt.future,undefined);
 assert.equal(state.lastMsgText.future,undefined);
 });
