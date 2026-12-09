// Flex free version: no Cloud Functions. Every action below is a normal Firestore write.
// The real protection is firestore.rules (it re-checks everything here, so a cheater who skips this file gets rejected).
// Bonus system: play credits only (no cash value). Admin switch and sign-up amount live in config/bonus.
// Premium: packs/{id} (head only), users/{uid}.subUntil (set by admins), config/pay (UPI + WhatsApp for the Get Premium button).
import {doc,collection,getDoc,getDocs,query,where,limit,orderBy,addDoc,setDoc,updateDoc,deleteDoc,writeBatch,serverTimestamp,increment,getCountFromServer} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
const EMAIL='@flexplayers.app';
const E=(code,msg)=>Object.assign(new Error(msg),{code:'functions/'+code});
const s=v=>String(v==null?'':v).trim();
const today=()=>new Date().toLocaleDateString('en-IN',{day:'numeric',month:'short',timeZone:'Asia/Kolkata'});
const note=(fs,uid,t)=>({ref:doc(collection(fs,'users',uid,'notifs')),data:{t:t.slice(0,200),at:today(),r:false,ts:Date.now()}});
export function makeCall(auth,fs){
  const who=()=>{if(!auth.currentUser)throw E('unauthenticated','Please login.');return auth.currentUser.uid};
  const mine=async()=>(await getDoc(doc(fs,'users',who()))).data()||{};
  const findUser=async(idv)=>{const id=s(idv).toLowerCase();if(/^\d{10}$/.test(id)){const m=await getDoc(doc(fs,'uidmap',id));return m.exists()?m.data().authUid:null}
    const q=await getDocs(query(collection(fs,'users'),where('un','==',id),limit(1)));return q.empty?null:q.docs[0].id};
  const log=async(act,target,detail)=>{const m=await mine();await addDoc(collection(fs,'adminLog'),{by:m.un,byId:who(),act,target:target||'',detail:detail||'',ts:Date.now(),at:today()})};
  const chunk=async(items,fn)=>{for(let i=0;i<items.length;i+=200){const b=writeBatch(fs);items.slice(i,i+200).forEach(x=>fn(b,x));await b.commit()}};
  const bonusCfg=async()=>{const c=await getDoc(doc(fs,'config','bonus'));const d=c.exists()?c.data():{};return{on:d.on===true,amt:Math.max(0,Math.floor(Number(d.amt)||0))}};
  const ops={
    async resolveLogin({id}){const m=await getDoc(doc(fs,'uidmap',s(id)));if(!m.exists())throw E('not-found','x');return{email:m.data().un+EMAIL}},
    async completeSignup(d){const uid=who();const name=s(d.name),un=s(d.un).toLowerCase(),gi=s(d.gi),nick=s(d.nick);
      if(d.ok18!==true)throw E('invalid-argument','Flex is only for players aged 18 or older.');
      if(!nick||nick.length>30)throw E('invalid-argument','Enter your in-game nickname.');
      if(!name||!gi)throw E('invalid-argument','Please fill all required fields.');
      if(!/^[a-z0-9_]{3,20}$/.test(un))throw E('invalid-argument','Invalid username.');
      for(let k=0;k<6;k++){const bc=await bonusCfg();const sb=bc.on?bc.amt:0;
        const u10='1'+String(Math.floor(Math.random()*1e9)).padStart(9,'0');const b=writeBatch(fs);
        b.set(doc(fs,'uidmap',u10),{authUid:uid,un});
        b.set(doc(fs,'users',uid),{uid:u10,name,un,ok18:true,gi,nick,gn:'Free Fire',pc:'FLEX'+u10.slice(-6),used:s(d.promo).toUpperCase().slice(0,20),role:'player',dep:0,win:0,bon:sb,pro:0,at:today(),createdAt:serverTimestamp()});
        b.set(doc(fs,'stats',uid),{un,name,pts:0,played:0,kills:0,rooms:[]});
        b.set(doc(fs,'pcmap','FLEX'+u10.slice(-6)),{authUid:uid});
        const n=note(fs,uid,'Welcome to Flex! Your UID is '+u10+'.'+(sb>0?' You got '+sb+' bonus.':''));b.set(n.ref,n.data);
        let made=false;
        try{await b.commit();made=true}catch(e){if(k===5)throw E('internal','Could not create your account. Try again.')}
        if(!made)continue;
        // promo code: count this player under the owner of the code (a failure here never breaks sign-up)
        const code=s(d.promo).toUpperCase().slice(0,20);
        if(code){try{const pm=await getDoc(doc(fs,'pcmap',code));
          if(pm.exists()&&pm.data().authUid!==uid)await setDoc(doc(fs,'users',pm.data().authUid,'referrals',uid),{un,nick,code,at:today(),ts:Date.now()})}catch(e){}}
        return{ok:true,bonus:sb}}},
    async joinRoom({roomId,team:tm,tname:tn2}){const uid=who(),rid=s(roomId);const [rs,u]=await Promise.all([getDoc(doc(fs,'rooms',rid)),mine()]);
      if(!rs.exists())throw E('not-found','Room not found.');const r=rs.data();
      if(u.blocked)throw E('permission-denied','Your account is blocked. Contact support.');
      if(!u.nick)throw E('failed-precondition','Please add your in-game nickname in Settings > Edit Profile first.');
      if(r.status!=='Open')throw E('failed-precondition','This room is closed for joining.');
      if((r.joined||0)>=r.max)throw E('failed-precondition','This room is full.');
      if((r.minPts||0)>0){const st=await getDoc(doc(fs,'stats',uid));const have=st.exists()?st.data().pts:0;if(have<r.minPts)throw E('failed-precondition','You need at least '+r.minPts+' points to join this room. You have '+have+'.')}
      // squad/duo: the captain lists teammates (UID or username). Only the captain joins and pays; the host sees the team.
      let team=[];const want=r.fmt==='Duo'?1:r.fmt==='Squad'?3:0;
      if(r.teamOnly&&(!Array.isArray(tm)||tm.filter(x=>s(x)).length!==want))throw E('failed-precondition','This room is only for full teams. Add all '+want+' teammate(s).');
      if(Array.isArray(tm)&&tm.length){if(!want)throw E('invalid-argument','This room is Solo, so you cannot add teammates.');if(tm.length>want)throw E('invalid-argument','You can add up to '+want+' teammate(s) in this room.');
        for(const x of tm){const id=s(x).toLowerCase();if(!id)continue;const tid=await findUser(id);if(!tid)throw E('not-found','Teammate not found: '+id);if(tid===uid)throw E('invalid-argument','You cannot add yourself.');
          const tun=/^\d{10}$/.test(id)?(await getDoc(doc(fs,'uidmap',id))).data().un:id;if(team.includes(tun))throw E('invalid-argument','Teammate repeated: '+id);team.push(tun)}}
      const seats=1+team.length;if((r.joined||0)+seats>r.max)throw E('failed-precondition','Not enough free seats for your team in this room.');
      const fee=Math.max(0,Math.floor(Number(r.coinFee)||0))*seats,have2=u.bon||0;
      if(fee>0){const bc=await bonusCfg();
        if(!bc.on)throw E('failed-precondition','Bonus is turned off right now, so this room cannot be joined.');
        if(have2<fee)throw E('failed-precondition','You need '+fee+' bonus to join this room. You have '+have2+'.')}
      const b=writeBatch(fs);
      b.set(doc(fs,'users',uid,'joins',rid),{title:r.title,fmt:r.fmt,fee:fee,rid:'',rpw:'',at:today(),ts:Date.now(),done:false,hid:r.hostId,hn:r.hostName||''});
      b.set(doc(fs,'rooms',rid,'players',uid),{un:u.un,uid:u.uid,name:u.name,gi:u.gi,nick:u.nick,team,tname:s(tn2||u.tn||'').slice(0,30)});
      b.set(doc(fs,'rooms',rid,'roster',uid),{un:u.un,name:u.name,tname:s(tn2||u.tn||'').slice(0,30),team});
      b.update(doc(fs,'rooms',rid),{joined:increment(seats)});
      if(fee>0)b.update(doc(fs,'users',uid),{bon:have2-fee,lastJoin:rid});
      const n=note(fs,uid,'You joined '+r.title+'.'+(fee>0?' '+fee+' bonus used.':'')+' Room ID and password will appear in My Matches.');b.set(n.ref,n.data);
      try{await b.commit()}catch(e){throw E('already-exists','Could not join. You may have joined already, the room just filled up, or your bonus changed.')}// promo commission for the owner of the code this player used (a failure here never breaks the join)
      if(fee>0&&u.used){try{const fc=await getDoc(doc(fs,'config','fees'));const pct=fc.exists()?Number(fc.data().refPct)||0:0,amt=Math.floor(fee*pct/100);
        if(amt>0){const pm=await getDoc(doc(fs,'pcmap',u.used));if(pm.exists()&&pm.data().authUid!==uid)await setDoc(doc(fs,'users',pm.data().authUid,'refEarn',rid+'_'+uid),{un:u.un,rid,title:r.title,fee,amt,at:today(),ts:Date.now()})}}catch(e){}}
      // host commission record (share of the premium fee for the room's host; admin pays it by hand; a failure here never breaks the join)
      if(fee>0&&r.hostId&&r.hostId!==uid){try{const fc=await getDoc(doc(fs,'config','fees'));const pct=fc.exists()?Number(fc.data().hostPct)||0:0,amt=Math.floor(fee*pct/100);
        if(amt>0)await setDoc(doc(fs,'users',r.hostId,'hostEarn',rid+'_'+uid),{un:u.un,rid,title:r.title,fee,amt,at:today(),ts:Date.now()})}catch(e){}}
      return{ok:true,paid:fee}},
    async claimRefunds(){const uid=who();const u=await mine();let bon=u.bon||0,refunds=Array.isArray(u.refunds)?u.refunds:[],total=0,count=0;
      const js=await getDocs(collection(fs,'users',uid,'joins'));
      for(const j of js.docs){const fee=j.data().fee||0;if(!(fee>0)||refunds.includes(j.id))continue;
        const rs=await getDoc(doc(fs,'rooms',j.id));if(!rs.exists()||rs.data().status!=='Cancelled')continue;
        const nr=[...refunds,j.id];
        try{await updateDoc(doc(fs,'users',uid),{bon:bon+fee,refunds:nr,lastRefund:j.id})}catch(e){continue}
        bon+=fee;refunds=nr;total+=fee;count++}
      if(count){const n=note(fs,uid,total+' bonus returned from '+count+' cancelled room(s).');await setDoc(n.ref,n.data)}
      return{ok:true,refunded:total,rooms:count}},
    async bonusConfig(){who();return bonusCfg()},
    async myReferrals(){const uid=who();const u=await mine();
      if(u.pc){try{const pr=doc(fs,'pcmap',u.pc);if(!(await getDoc(pr)).exists())await setDoc(pr,{authUid:uid})}catch(e){}}
      const q=await getDocs(collection(fs,'users',uid,'referrals'));
      const L=q.docs.map(d=>d.data()).sort((a,b)=>(b.ts||0)-(a.ts||0));
      return{code:u.pc||'',count:L.length,list:L.slice(0,100).map(x=>({un:x.un,nick:x.nick,at:x.at}))}},
    async hostSaveRoom({id,room:r}){const uid=who(),m=await mine();
      const room={title:s(r.title),mode:s(r.mode),fmt:s(r.fmt),max:Number(r.max),fee:0,pv:0,prize:0,start:s(r.start),resultBy:s(r.resultBy),
        rules:(r.rules||[]).map(s).filter(Boolean).slice(0,30),pp:(r.pp&&r.pp.length?r.pp:[12,9,8,7,6,5,4,3,2,1]).slice(0,20).map(x=>Math.max(0,Math.floor(Number(x)||0))),kp:r.kp==null?1:Number(r.kp),minPts:Math.max(0,Math.floor(Number(r.minPts)||0)),teamOnly:!!r.teamOnly,
        coinFee:Math.max(0,Math.floor(Number(r.coinFee)||0))};
      if(!room.title||!room.rules.length||!(room.max>=2)||!room.start||!room.resultBy)throw E('invalid-argument','Check the numbers, times and rules.');
      try{const hs=await getDoc(doc(fs,'hostStats',uid));if(!hs.exists())await setDoc(doc(fs,'hostStats',uid),{name:m.name,hostUid:m.uid,sum:0,count:0});
        if(id){await updateDoc(doc(fs,'rooms',s(id)),room);return{id}}
        const ref=await addDoc(collection(fs,'rooms'),{...room,hostId:uid,hostUid:m.uid,hostName:m.name,status:'Open',joined:0,watching:0,total:0,createdAt:serverTimestamp()});return{id:ref.id}}
      catch(e){throw E('permission-denied','Could not save the room. Only open rooms can be edited, you must be a host, and a room can cost bonus only while bonus is turned on.')}},
    async hostSetCreds({roomId,rid,rpw,mins}){const id=s(roomId);if(!s(rid)||!s(rpw))throw E('invalid-argument','Enter both Room ID and password.');
      const rs=await getDoc(doc(fs,'rooms',id));if(!rs.exists())throw E('not-found','Room not found.');
      const ps=await getDocs(collection(fs,'rooms',id,'players'));
      // players see the Room ID and password only from (start time - mins). 0 = show now.
      const mm=Math.max(0,Math.min(180,Math.floor(Number(mins)||0)));const st=Date.parse(rs.data().start);const showAt=(mm>0&&!isNaN(st))?st-mm*60000:0;
      try{await chunk(ps.docs,(b,p)=>{b.update(doc(fs,'users',p.id,'joins',id),{rid:s(rid),rpw:s(rpw),showAt});const n=note(fs,p.id,showAt>Date.now()?'Room ID and password for '+rs.data().title+' will show '+mm+' minute(s) before the start.':'Room ID and password are ready for '+rs.data().title+'.');b.set(n.ref,n.data)});
        await updateDoc(doc(fs,'rooms',id),{status:'Live'})}catch(e){throw E('permission-denied','Could not publish. Is this your room and not completed?')}
      return{ok:true,players:ps.size}},
    async hostPublishResult({roomId,rows}){const id=s(roomId);const rs=await getDoc(doc(fs,'rooms',id));if(!rs.exists())throw E('not-found','Room not found.');
      const room=rs.data(),ps=await getDocs(collection(fs,'rooms',id,'players'));const by={};ps.docs.forEach(p=>{by[p.data().uid]=p;by[p.data().un]=p});
      if(!Array.isArray(rows)||rows.length!==ps.size)throw E('invalid-argument','Enter the result for all '+ps.size+' joined players.');
      const tbl=room.pp&&room.pp.length?room.pp:[12,9,8,7,6,5,4,3,2,1],kp=room.kp==null?1:room.kp,seen=new Set(),out=[];
      for(const x of rows){const p=by[s(x.who).toLowerCase()]||by[s(x.who)],rank=Math.floor(Number(x.rank)),kills=Math.floor(Number(x.kills));
        if(!p||seen.has(p.id))throw E('invalid-argument','Player not found or repeated: '+s(x.who));
        if(!(rank>=1&&rank<=100)||!(kills>=0&&kills<=60))throw E('invalid-argument','Rank must be 1 to 100 and kills 0 to 60.');
        seen.add(p.id);const pp=tbl[rank-1]||0,kpts=kills*kp;out.push({id:p.id,un:p.data().un,team:p.data().tname||'',rank,kills,pp,kpts,pts:pp+kpts})}
      out.sort((a,b)=>a.rank-b.rank||b.pts-a.pts);const board=out.map(o=>({name:o.un,team:o.team,kills:o.kills,pts:o.pts}));
      try{await chunk(out,(b,o)=>{b.update(doc(fs,'users',o.id,'joins',id),{done:true,res:{rank:o.rank,kills:o.kills,pp:o.pp,kpts:o.kpts,pts:o.pts,win:0,board}});
          const n=note(fs,o.id,'Result for '+room.title+': rank #'+o.rank+', '+o.pts+' points.');b.set(n.ref,n.data)});
        await updateDoc(doc(fs,'rooms',id),{status:'Completed',paid:0,collected:0,cut:0,hostEarn:0,resultAt:Date.now(),board:out.map(o=>({name:o.un,team:o.team,rank:o.rank,kills:o.kills,pts:o.pts,win:0}))})}
      catch(e){throw E('permission-denied','Could not publish the result. Is this your room, and is it not already completed?')}return{ok:true}},
    async syncStats(){const uid=who();const [u,st,js]=await Promise.all([mine(),getDoc(doc(fs,'stats',uid)),getDocs(collection(fs,'users',uid,'joins'))]);
      // older accounts: register the promo code once so other players can use it
      if(u.pc){try{const pr=doc(fs,'pcmap',u.pc);if(!(await getDoc(pr)).exists())await setDoc(pr,{authUid:uid})}catch(e){}}
      let cur=st.exists()?st.data():null;
      if(!cur){cur={un:u.un,name:u.name,pts:0,played:0,kills:0,rooms:[]};await setDoc(doc(fs,'stats',uid),cur)}
      for(const j of js.docs){const d=j.data();if(!d.done||!d.res||cur.rooms.includes(j.id))continue;
        const dn=new Date(),mon=dn.getUTCFullYear()+'-'+(dn.getUTCMonth()+1);const n={pts:cur.pts+d.res.pts,played:cur.played+1,kills:cur.kills+d.res.kills,rooms:[...cur.rooms,j.id],last:j.id,mon,mpts:(cur.mon===mon?(cur.mpts||0):0)+d.res.pts};
        await updateDoc(doc(fs,'stats',uid),n);cur={...cur,...n}}
      return{ok:true}},
    // leaderboard = this month only (UTC month); it starts again from zero every month. Total points stay in stats.pts.
    // follower / following counts (shown on Top lists and host profile)
    async followCounts(uid){const c=async n=>{try{return(await getCountFromServer(collection(fs,'users',uid,n))).data().count}catch(e){return 0}};const [fc,fg]=await Promise.all([c('followers'),c('following')]);return{fc,fg}},
    async topPlayers(){who();const dn=new Date(),mon=dn.getUTCFullYear()+'-'+(dn.getUTCMonth()+1);const q=await getDocs(query(collection(fs,'stats'),orderBy('mpts','desc'),limit(100)));
      const top=q.docs.filter(d=>d.data().mon===mon&&d.data().mpts>0).slice(0,10);
      return Promise.all(top.map(async d=>({...d.data(),pts:d.data().mpts,...(await ops.followCounts(d.id))})))},
    // history cleanup: the player's own finished matches and notifications older than 30 days (only matches already counted in stats)
    async cleanupHistory(){const uid=who(),cut=Date.now()-30*86400000;const st=await getDoc(doc(fs,'stats',uid));const synced=st.exists()?(st.data().rooms||[]):[];
      const [js,nf]=await Promise.all([getDocs(collection(fs,'users',uid,'joins')),getDocs(collection(fs,'users',uid,'notifs'))]);const del=[];
      js.docs.forEach(j=>{const d=j.data();if(d.done&&(d.ts||Infinity)<cut&&synced.includes(j.id))del.push(j.ref)});nf.docs.forEach(n=>{if((n.data().ts||Infinity)<cut)del.push(n.ref)});
      let c=0;if(del.length){try{await chunk(del,(b,r)=>b.delete(r));c=del.length}catch(e){}}return{ok:true,deleted:c}},
    async topHosts(){who();const q=await getDocs(query(collection(fs,'hostStats'),limit(50)));
      const top=q.docs.map(d=>({id:d.id,...d.data()})).filter(x=>x.count>0).sort((a,b)=>b.sum/b.count-a.sum/a.count||b.count-a.count).slice(0,10);
      return Promise.all(top.map(async x=>({...x,...(await ops.followCounts(x.id))})))},
    async hostProfile({id}){who();const h=await getDoc(doc(fs,'hostStats',s(id)));if(!h.exists())throw E('not-found','Host not found.');
      const rs=await getDocs(query(collection(fs,'rooms'),where('hostId','==',h.id),limit(50)));const L=rs.docs.map(d=>({id:d.id,...d.data()}));
      const {fc,fg}=await ops.followCounts(h.id);
      return{id:h.id,...h.data(),followers:fc,following:fg,hosted:L.length,completed:L.filter(x=>x.status==='Completed').length,recent:L.sort((a,b)=>(b.status==='Open')-(a.status==='Open')||String(b.start).localeCompare(String(a.start))).slice(0,10).map(x=>({id:x.id,title:x.title,status:x.status,joined:x.joined||0,max:x.max||0}))}},
    async findHost({uid}){who();const q=await getDocs(query(collection(fs,'hostStats'),where('hostUid','==',s(uid)),limit(1)));
      if(q.empty)throw E('not-found','Host not found.');return ops.hostProfile({id:q.docs[0].id})},
    async rateHost({roomId,stars,text}){const uid=who(),id=s(roomId),n=Math.floor(Number(stars));if(!(n>=1&&n<=5))throw E('invalid-argument','Choose 1 to 5 stars.');
      const [rs,m]=await Promise.all([getDoc(doc(fs,'rooms',id)),mine()]);if(!rs.exists())throw E('not-found','Room not found.');const hid=rs.data().hostId;
      const b=writeBatch(fs);b.set(doc(fs,'rooms',id,'ratings',uid),{stars:n,t:s(text).slice(0,200),un:m.un,ts:Date.now()});
      b.update(doc(fs,'hostStats',hid),{sum:increment(n),count:increment(1),lastRoom:id});
      try{await b.commit()}catch(e){throw E('already-exists','You can rate a host once per match, after the result is published.')}return{ok:true}},
    async reportRoom({roomId,text}){const uid=who(),id=s(roomId);if(!s(text))throw E('invalid-argument','Write what is wrong.');
      const [rs,m]=await Promise.all([getDoc(doc(fs,'rooms',id)),mine()]);if(!rs.exists())throw E('not-found','Room not found.');
      try{await setDoc(doc(fs,'reports',id+'_'+uid),{roomId:id,hostId:rs.data().hostId,by:uid,un:m.un,t:s(text).slice(0,300),ts:Date.now()})}
      catch(e){throw E('already-exists','You already reported this match.')}return{ok:true}},
    async resetPassword(){throw E('failed-precondition','Password reset is not available yet. Please contact the admin.')},
    async adminHoldUser({id,hold}){const t=await findUser(id);if(!t)throw E('not-found','User not found.');if(t===who())throw E('failed-precondition','You cannot do this to yourself.');
      try{await updateDoc(doc(fs,'users',t),{hold:!!hold})}catch(e){throw E('permission-denied','You are not allowed to do this for this account.')}await log(hold?'hold':'unhold',s(id),'');return{ok:true}},
    async adminSetFees(d){const k=['cutPercent','hostPct','serverPct','refPct','cashierPercent','bonusUsePercent','minWithdraw','maxWithdraw'],o={};
      for(const x of k){const v=Number(d[x]);if(!(v>=0)||v>100000)throw E('invalid-argument','Check the numbers.');o[x]=v}
      for(const x of k.slice(0,6)){if(o[x]>100)throw E('invalid-argument','Percent values cannot be more than 100.')}
      try{await setDoc(doc(fs,'config','fees'),o)}catch(e){throw E('permission-denied','Only the head admin can change settings.')}await log('settings','fees','');return{ok:true}},
    async adminSetBonus({on,amt}){const v=Math.floor(Number(amt));if(!(v>=0)||v>100000)throw E('invalid-argument','Bonus amount must be 0 to 100000.');
      try{await setDoc(doc(fs,'config','bonus'),{on:!!on,amt:v})}catch(e){throw E('permission-denied','Only the head admin can change bonus settings.')}
      await log('settings','bonus',(on?'on ':'off ')+v);return{ok:true}},
    // ---------- premium subscription ----------
    // Anyone with admin rights can switch it off. A normal admin can only add the days of an active pack. The head admin can add any days.
    async adminSetSub({id,packId,days,off}){const t=await findUser(id);if(!t)throw E('not-found','User not found.');
      const ts=await getDoc(doc(fs,'users',t));const cur=Math.max(0,Math.floor(Number(ts.data().subUntil)||0));
      if(off){try{await updateDoc(doc(fs,'users',t),{subUntil:0,subPack:''})}catch(e){throw E('permission-denied','You are not allowed to do this for this account.')}
        await log('sub-off',s(id),'');const n=note(fs,t,'Your premium has been stopped.');await setDoc(n.ref,n.data);return{ok:true}}
      let d=0,pk=s(packId).toLowerCase();
      if(pk&&pk!=='custom'){const ps=await getDoc(doc(fs,'packs',pk));if(!ps.exists()||ps.data().on!==true)throw E('failed-precondition','This pack is not available.');d=ps.data().days}
      else{pk='custom';d=Math.floor(Number(days))}
      if(!(d>=1)||d>3650)throw E('invalid-argument','Days must be 1 to 3650.');
      const until=Math.max(cur,Date.now())+d*86400000;
      try{await updateDoc(doc(fs,'users',t),{subUntil:until,subPack:pk})}catch(e){throw E('permission-denied','Not allowed. A normal admin can only add the days of an active pack. Check your phone clock too.')}
      await log('sub-on',s(id),pk+' '+d+'d');
      const n=note(fs,t,'Your premium is active until '+new Date(until).toLocaleDateString('en-IN',{day:'numeric',month:'short',year:'numeric',timeZone:'Asia/Kolkata'})+'.');await setDoc(n.ref,n.data);
      return{ok:true,until}},
    // premium balance: admin adds (after payment) or removes by hand; the same balance is used when a player joins a room with a fee
    async adminAdjustBon({id,delta}){const t=await findUser(id);if(!t)throw E('not-found','User not found.');const d=Math.floor(Number(delta));
      if(!d||Math.abs(d)>100000)throw E('invalid-argument','Enter a number from 1 to 100000 (use minus to remove).');
      const cur=Math.max(0,Math.floor(Number((await getDoc(doc(fs,'users',t))).data().bon)||0)),nb=Math.max(0,cur+d);
      try{await updateDoc(doc(fs,'users',t),{bon:nb})}catch(e){throw E('permission-denied','Not allowed. The head admin must turn this on for admins (Settings), and admins can add only up to the limit set there.')}
      await log('bon',s(id),(d>0?'+':'')+d+' -> '+nb);const n=note(fs,t,d>0?d+' premium added. Balance: '+nb:Math.abs(d)+' premium removed. Balance: '+nb);await setDoc(n.ref,n.data);return{ok:true,bon:nb}},
    // ---------- host application: a player asks, an admin approves (role becomes host) or rejects ----------
    async applyHost(){const uid=who(),u=await mine();if(u.role!=='player')throw E('failed-precondition','Only players can apply to become a host.');
      if(u.blocked||u.hold)throw E('permission-denied','Your account cannot apply right now. Contact support.');
      try{await setDoc(doc(fs,'hostApps',uid),{un:u.un,name:u.name,uid:u.uid,nick:u.nick||'',at:today(),ts:Date.now()})}catch(e){throw E('permission-denied','Could not send your application. Try again.')}return{ok:true}},
    async adminHostApp({id,approve}){const k=s(id);if(!k)throw E('invalid-argument','Missing application.');
      if(approve){try{await updateDoc(doc(fs,'users',k),{role:'host'})}catch(e){throw E('permission-denied','You are not allowed to do this for this account.')}}
      try{await deleteDoc(doc(fs,'hostApps',k))}catch(e){throw E('permission-denied','Could not close this application.')}
      const n=note(fs,k,approve?'You are now a host. Open the Host app to create free rooms. For premium rooms, ask an admin.':'Your host application was not approved this time.');await setDoc(n.ref,n.data);
      await log(approve?'host-yes':'host-no',k,'');return{ok:true}},
    // official host = checked by admin (tag shown to players); normal host = anyone approved as host
    async adminSetOfficial({id,official}){const t=await findUser(id);if(!t)throw E('not-found','User not found.');
      try{await updateDoc(doc(fs,'hostStats',t),{official:!!official})}catch(e){throw E('permission-denied','Not allowed. The host must create at least one room first, so the host profile exists.')}
      await log(official?'official-on':'official-off',s(id),'');return{ok:true}},
    // ---------- follow / follow back / unfollow (works for players, hosts and admins; use UID or username) ----------
    async followUser({id}){const me=who(),t=await findUser(id);if(!t)throw E('not-found','User not found.');if(t===me)throw E('failed-precondition','You cannot follow yourself.');
      const [m,tu]=await Promise.all([mine(),getDoc(doc(fs,'uidmap',/^\d{10}$/.test(s(id))?s(id):'x'))]);
      let tun=tu.exists()?tu.data().un:s(id).toLowerCase();
      if((await getDoc(doc(fs,'users',me,'following',t))).exists())throw E('already-exists','You already follow this person.');
      const b=writeBatch(fs);b.set(doc(fs,'users',me,'following',t),{un:tun,at:today(),ts:Date.now()});b.set(doc(fs,'users',t,'followers',me),{un:m.un,at:today(),ts:Date.now()});
      try{await b.commit()}catch(e){throw E('permission-denied','Could not follow. Try again.')}return{ok:true}},
    async unfollowUser({id}){const me=who(),t=await findUser(id);if(!t)throw E('not-found','User not found.');
      const b=writeBatch(fs);b.delete(doc(fs,'users',me,'following',t));b.delete(doc(fs,'users',t,'followers',me));
      try{await b.commit()}catch(e){throw E('permission-denied','Could not unfollow. Try again.')}return{ok:true}},
    async adminSetPerms({balOn,balMax,blockOn,roleOn,cancelOn}){const v=Math.floor(Number(balMax));if(!(v>=0)||v>100000)throw E('invalid-argument','Limit must be 0 to 100000.');
      try{await setDoc(doc(fs,'config','perms'),{balOn:!!balOn,balMax:v,blockOn:blockOn!==false,roleOn:roleOn!==false,cancelOn:cancelOn!==false})}catch(e){throw E('permission-denied','Only the head admin can change this.')}
      await log('settings','perms',(balOn?'on ':'off ')+v);return{ok:true}},
    // admin sees everything about one host: rooms, premium rooms, players, premium collected, commission earned, rating, followers
    async adminHostDetail({id}){const t=await findUser(id);if(!t)throw E('not-found','User not found.');
      const [rs,hs,he,fc]=await Promise.all([getDocs(query(collection(fs,'rooms'),where('hostId','==',t),limit(200))),getDoc(doc(fs,'hostStats',t)),getDocs(collection(fs,'users',t,'hostEarn')),ops.followCounts(t)]);
      const R=rs.docs.map(d=>d.data()),P=R.filter(r=>r.coinFee>0),h=hs.exists()?hs.data():{};
      return{official:!!h.official,rating:h.count?Math.round(h.sum/h.count*100)/100:0,ratings:h.count||0,rooms:R.length,completed:R.filter(r=>r.status==='Completed').length,
        premiumRooms:P.length,premiumPlayers:P.reduce((a,r)=>a+(r.joined||0),0),collected:P.reduce((a,r)=>a+r.coinFee*(r.joined||0),0),earned:he.docs.reduce((a,d)=>a+(d.data().amt||0),0),...fc}},
    // fixed points per format, set by the head admin once; every new room of that format uses them
    async adminSetPoints(data){const out={};for(const m of['Solo','Duo','Squad']){const c=(data||{})[m];if(!c)continue;const kp=Number(c.kp),pp=(c.pp||[]).map(Number);
        if(!(kp>=0&&kp<=100))throw E('invalid-argument',m+': points per kill must be 0 to 100.');if(!pp.length||pp.length>20||pp.some(x=>!(x>=0&&x<=1000)))throw E('invalid-argument',m+': rank points must be 1 to 20 numbers, each 0 to 1000.');out[m]={kp,pp}}
      try{await setDoc(doc(fs,'config','points'),out)}catch(e){throw E('permission-denied','Only the head admin can change this.')}await log('settings','points','');return{ok:true}},
    // community links (label + https link), set by the head admin and shown to players
    async adminSetLinks({items}){const L=(Array.isArray(items)?items:[]).slice(0,10).map(x=>({t:s(x.t).slice(0,40),u:s(x.u).slice(0,300)})).filter(x=>x.t&&x.u);
      if(L.some(x=>!/^https:\/\/[^\s]+$/.test(x.u)))throw E('invalid-argument','Every link must start with https://');
      try{await setDoc(doc(fs,'config','links'),{items:L})}catch(e){throw E('permission-denied','Only the head admin can change this.')}await log('settings','links','');return{ok:true}},
    // room players (public roster): name, username, team, rank, points, followers, following. Counts are loaded for the first 24 players.
    async roomPlayers({roomId}){who();const rid=s(roomId);const q=await getDocs(query(collection(fs,'rooms',rid,'roster'),limit(60)));
      const L=await Promise.all(q.docs.map(async(d,i)=>{const x={id:d.id,...d.data()};if(i>=24)return x;
        try{const st=await getDoc(doc(fs,'stats',d.id));x.pts=st.exists()?(st.data().pts||0):0;
          x.rank=(await getCountFromServer(query(collection(fs,'stats'),where('pts','>',x.pts)))).data().count+1;Object.assign(x,await ops.followCounts(d.id))}catch(e){}return x}));
      return L.sort((a,b)=>String(a.un).localeCompare(String(b.un)))},
    // invite another player to a room you joined (by UID or username); he sees it in his profile
    async inviteToRoom({roomId,id}){const me=who(),rid=s(roomId);const [rs,ro,m]=await Promise.all([getDoc(doc(fs,'rooms',rid)),getDoc(doc(fs,'rooms',rid,'roster',me)),mine()]);
      if(!rs.exists()||rs.data().status!=='Open')throw E('failed-precondition','This room is not open.');if(!ro.exists())throw E('failed-precondition','Join the room first, then invite others.');
      const t=await findUser(id);if(!t)throw E('not-found','Player not found.');if(t===me)throw E('failed-precondition','You cannot invite yourself.');
      if((await getDoc(doc(fs,'rooms',rid,'roster',t))).exists())throw E('already-exists','This player has already joined.');
      try{await setDoc(doc(fs,'users',t,'invites',rid+'_'+me),{rid,title:s(rs.data().title).slice(0,80),by:m.un,fee:rs.data().coinFee||0,at:today(),ts:Date.now()})}catch(e){throw E('permission-denied','Could not send the invite. Try again.')}return{ok:true}},
    // players who joined before the roster existed: add their own name to the room roster (self only, room must be open)
    async ensureRoster({roomId}){const me=who(),rid=s(roomId);const [rs,j,ro]=await Promise.all([getDoc(doc(fs,'rooms',rid)),getDoc(doc(fs,'users',me,'joins',rid)),getDoc(doc(fs,'rooms',rid,'roster',me))]);
      if(!rs.exists()||rs.data().status!=='Open'||!j.exists()||ro.exists())return{ok:true};const u=await mine();
      try{await setDoc(doc(fs,'rooms',rid,'roster',me),{un:u.un,name:u.name,tname:s(u.tn||'').slice(0,30),team:[]})}catch(e){}return{ok:true}},
    async dismissInvite({id}){const me=who();try{await deleteDoc(doc(fs,'users',me,'invites',s(id)))}catch(e){throw E('permission-denied','Could not remove it.')}return{ok:true}},
    async adminSavePack({id,name,days,price,on}){const k=s(id).toLowerCase(),dd=Math.floor(Number(days)),pr=Math.floor(Number(price));
      if(!/^[a-z0-9_]{1,20}$/.test(k))throw E('invalid-argument','Pack code: 1 to 20 small letters, numbers or underscore.');
      if(!s(name)||s(name).length>40)throw E('invalid-argument','Write a pack name.');
      if(!(dd>=1)||dd>3650)throw E('invalid-argument','Days must be 1 to 3650.');if(!(pr>=0)||pr>100000)throw E('invalid-argument','Price must be 0 to 100000.');
      try{await setDoc(doc(fs,'packs',k),{name:s(name),days:dd,price:pr,on:on!==false})}catch(e){throw E('permission-denied','Only the head admin can change packs.')}
      await log('pack',k,s(name)+' '+dd+'d '+pr);return{ok:true}},
    async adminDeletePack({id}){const k=s(id).toLowerCase();try{await deleteDoc(doc(fs,'packs',k))}catch(e){throw E('permission-denied','Only the head admin can delete packs.')}await log('pack-delete',k,'');return{ok:true}},
    async adminSavePay({upi,wa,note:nt}){try{await setDoc(doc(fs,'config','pay'),{upi:s(upi).slice(0,60),wa:s(wa).slice(0,200),note:s(nt).slice(0,200)})}catch(e){throw E('permission-denied','Only the head admin can change this.')}
      await log('settings','pay','');return{ok:true}},
    async adminBlockUser({id,blocked}){const t=await findUser(id);if(!t)throw E('not-found','User not found.');if(t===who())throw E('failed-precondition','You cannot block yourself.');
      try{await updateDoc(doc(fs,'users',t),{blocked:!!blocked})}catch(e){throw E('permission-denied','Only the head admin can blacklist an admin.')}await log(blocked?'block':'unblock',s(id),'');return{ok:true}},
    async adminSetRole({id,role}){const t=await findUser(id);if(!t)throw E('not-found','User not found.');if(t===who())throw E('failed-precondition','You cannot change your own role.');
      if(!['player','host','admin'].includes(s(role)))throw E('invalid-argument','Role must be player, host or admin.');
      try{await updateDoc(doc(fs,'users',t),{role:s(role)})}catch(e){throw E('permission-denied','Only the head admin can change an admin.')}await log('role',s(id),s(role));return{ok:true}},
    async adminCancelRoom({roomId,reason}){const id=s(roomId),why=s(reason).slice(0,100);if(!why)throw E('invalid-argument','Write a reason.');
      const ps=await getDocs(collection(fs,'rooms',id,'players'));
      await updateDoc(doc(fs,'rooms',id),{status:'Cancelled',cancelReason:why});
      await chunk(ps.docs,(b,p)=>{const n=note(fs,p.id,'A room you joined was cancelled. Reason: '+why);b.set(n.ref,n.data)});
      await log('cancel-room',id,why);return{ok:true}}
  };
  return async(name,data)=>{if(!ops[name])throw E('failed-precondition','This feature is not available in the free version.');return ops[name](data||{})};
}
