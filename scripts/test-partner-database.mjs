import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const runtime=process.env.PGLITE_ENTRY;
if(!runtime) throw new Error("Set PGLITE_ENTRY to the installed @electric-sql/pglite dist/index.js file.");
const {PGlite}=await import(pathToFileURL(resolve(runtime)));
const db=new PGlite();
const u=randomUUID(), admin=randomUUID(), other=randomUUID();
const userEmail="partner@example.invalid";
const q=async (sql,args=[]) => (await db.query(sql,args)).rows;
const scalar=async (sql,args)=>Object.values((await q(sql,args))[0])[0];
const file=(rel)=>readFile(new URL(rel,import.meta.url),"utf8");
try {
  await db.exec(await file("./fixtures/partner-schema.sql"));
  await db.exec(await file("../supabase/migrations/20260824110902_atomic_slickpay_observations.sql"));
  await db.exec(await file("../supabase/migrations/20261114193941_partner_program.sql"));
  await db.exec(await file("../supabase/migrations/20261115154539_partner_operations.sql"));
  await db.exec(await file("../supabase/migrations/20261115162323_partner_toolkit.sql"));
  await db.exec(await file("../supabase/migrations/20261126184133_allow_encrypted_inventory_pins.sql"));
  await db.exec(await file("../supabase/migrations/20261126184135_order_activation_revision.sql"));
  await q("insert into public.inventory(profile_pin) values ('0123'), ('enc:v1:{\"ciphertext\":\"test\"}')");
  await assert.rejects(() => q("insert into public.inventory(profile_pin) values ('invalid')"), /inventory_profile_pin_check/);
  await q("insert into public.orders(order_id,amount,status,payment_status,items) values ('ORD-revision',100,'pending','paid','[]')");
  assert.equal(await scalar("update public.orders set customer_whatsapp='test' where order_id='ORD-revision' returning activation_revision"),0);
  assert.equal(await scalar("update public.orders set items='[{\"name\":\"Spotify\"}]' where order_id='ORD-revision' and activation_revision=0 returning activation_revision"),1);
  assert.deepEqual(await q("update public.orders set items='[]' where order_id='ORD-revision' and activation_revision=0 returning activation_revision"),[]);
  assert.equal(await scalar("update public.orders set status='active' where order_id='ORD-revision' returning activation_revision"),2);
  await q("delete from public.orders where order_id='ORD-revision'");
  await q("delete from public.inventory where profile_pin is not null");
  await db.exec(await file("../supabase/migrations/20261126191405_require_encrypted_inventory_pins.sql"));
  await assert.rejects(() => q("insert into public.inventory(profile_pin) values ('0123')"), /inventory_profile_pin_check/);
  await q("insert into auth.users(id,email,email_confirmed_at,created_at) values($1,$4,now(),now()-interval '1 day'),($2,null,null,now()),($3,null,null,now())",[u,admin,other,userEmail]);
  await q("insert into public.orders(order_id,assigned_email,amount,status,payment_status,items) values ('ORD-legacy',$1,100,'active','paid','[{\"name\":\"Spotify 1 mois\"}]')",[userEmail]);
  await db.exec(await file("../supabase/migrations/20261126185526_link_orders_to_customer_identity.sql"));
  await db.exec(await file("../supabase/migrations/20261126190322_expire_stalled_wallet_deposits.sql"));
  await db.exec(await file("../supabase/migrations/20261126190849_claim_netflix_login_requests.sql"));
  assert.equal(await scalar("select customer_user_id from public.orders where order_id='ORD-legacy'"),u);
  await db.exec("set role authenticated");
  await assert.rejects(()=>q("insert into public.orders(order_id,amount,status,payment_status,items,customer_user_id) values ('ORD-untrusted',1,'pending','unpaid','[]',$1)",[u]),/ORDER_OWNER_REQUIRES_SERVER/);
  await db.exec("reset role");
  await q("insert into public.orders(order_id,assigned_email,customer_user_id,amount,status,payment_status,items,renewal_order_id) values ('ORD-valid-renewal','new@example.invalid',$1,100,'pending','paid','[{\"name\":\"Spotify 1 mois\"}]','ORD-legacy'), ('ORD-other-renewal',$3,$2,100,'pending','paid','[{\"name\":\"Spotify 1 mois\"}]','ORD-legacy')",[u,other,userEmail]);
  await assert.rejects(()=>scalar("select public.assign_inventory_for_order('ORD-other-renewal',now())"), /RENEWAL_ORDER_INVALID/);
  assert.equal((await scalar("select public.assign_inventory_for_order('ORD-valid-renewal',now())")).status,"awaiting_manual_activation");
  const inventoryOne=randomUUID(), inventoryTwo=randomUUID(), sharedMailbox="a".repeat(64);
  await q("update public.orders set expires_at = (now()+interval '1 hour') at time zone 'UTC' where order_id in ('ORD-valid-renewal','ORD-other-renewal')");
  await q("insert into public.inventory(id,assigned_order_id,is_used,service) values($1,'ORD-valid-renewal',true,'Netflix'),($2,'ORD-other-renewal',true,'Netflix')",[inventoryOne,inventoryTwo]);
  const claimNetflix=(order,profile,actor)=>scalar("select public.begin_netflix_login_request($1,$2,$3,$4)",[sharedMailbox,order,profile,actor]);
  const login=await claimNetflix("ORD-valid-renewal",inventoryOne,u);
  assert.equal((await claimNetflix("ORD-valid-renewal",inventoryOne,u)).request_id,login.request_id);
  assert.equal(await claimNetflix("ORD-other-renewal",inventoryTwo,other),null);
  assert.equal(await scalar("select public.finish_netflix_login_request($1,$2)",[login.request_id,u]),true);
  assert.equal(await scalar("select public.finish_netflix_login_request($1,$2)",[login.request_id,u]),false);
  assert.notEqual((await claimNetflix("ORD-other-renewal",inventoryTwo,other)).request_id,login.request_id);
  await q("delete from public.inventory where id in ($1,$2)",[inventoryOne,inventoryTwo]);
  await q("delete from public.orders where order_id in ('ORD-valid-renewal','ORD-other-renewal','ORD-legacy')");
  await db.exec(`
    create schema vault; create schema net; create schema cron;
    create table vault.decrypted_secrets (name text, decrypted_secret text);
    create table net.requests (id bigint generated always as identity, url text);
    create function net.http_post(url text,body jsonb,headers jsonb,timeout_milliseconds integer)
      returns bigint language sql as $$insert into net.requests(url) values($1) returning id$$;
    create function cron.schedule(text,text,text) returns bigint language sql as $$select 1::bigint$$;
  `);
  const operationsSql=await file("../supabase/migrations/20261126191403_schedule_pending_operations.sql");
  await db.exec(operationsSql.replace(/^create extension[^;]+;$/gm,""));
  assert.equal(await scalar("select aura_internal.schedule_operations(true)"),null);
  await q("insert into vault.decrypted_secrets values ('aura_operations_cron_secret','fixture')");
  assert.equal(await scalar("select aura_internal.schedule_operations()"),null);
  await q("insert into public.orders(order_id,amount,status,payment_status,items,slickpay_invoice_id) values ('ORD-cron',100,'pending','unpaid','[]','fixture')");
  assert.equal(Number(await scalar("select aura_internal.schedule_operations()")),1);
  assert.equal(await scalar("select count(*)::int from aura_internal.operation_requests"),1);
  await q("delete from public.orders where order_id='ORD-cron'");
  for (const role of ["anon","authenticated"]) {
    assert.equal(await scalar("select has_table_privilege($1,'public.wallet_transactions','select')",[role]),false);
    assert.equal(await scalar("select has_function_privilege($1,'public.observe_wallet_deposit(uuid,text,text,numeric)','execute')",[role]),false);
    assert.equal(await scalar("select has_function_privilege($1,'public.partner_netflix_stock()','execute')",[role]),false);
    assert.equal(await scalar("select has_table_privilege($1,'public.partner_reminder_deliveries','select')",[role]),false);
    assert.equal(await scalar("select has_table_privilege($1,'public.partner_order_settings','select')",[role]),false);
  }
  await db.exec("set role authenticated");
  await assert.rejects(() => q("insert into public.orders(order_id,amount,status,payment_status,items,partner_user_id) values ('forged',1,'pending','paid','[]',$1)",[u]), /PARTNER_ORDER_REQUIRES_SERVER/);
  await db.exec("set role service_role");
  const answers={monthly_volume:"5000_15000",sales_channel:"WEB",profile:"BUSINESS",products:"Netflix",quick_contact:"testuser"};
  const apply=(id,automatic)=>scalar("select public.submit_partner_application($1,$2,$3,$4)",[id,userEmail,answers,automatic]);
  const state=async(id=u)=>(await q("select partner_status,wallet_balance,total_spent,has_unlocked_tiers,partner_tier from public.partner_accounts where user_id=$1",[id]))[0];
  assert.equal(await apply(u,false),"PENDING");
  await assert.rejects(()=>apply(u,false),/PARTNER_ALREADY_APPLIED/);
  await assert.rejects(()=>scalar("select public.begin_wallet_deposit($1,$2,3000)",[u,randomUUID()]),/PARTNER_NOT_APPROVED/);
  const review=(application,status)=>scalar("select public.review_partner_application($1,$2,$3,$4)",[application,admin,status,"fixture"]);
  const latest=()=>scalar("select id from public.partner_applications where user_id=$1 order by submitted_at desc limit 1",[u]);
  assert.equal(await review(await latest(),"REJECTED"),true);
  assert.equal((await state()).partner_status,"REJECTED");
  assert.equal(await apply(u,false),"PENDING");
  const application=await latest();
  assert.equal(await review(application,"APPROVED"),true);
  assert.equal(await review(application,"REJECTED"),false);
  assert.equal(await apply(other,true),"APPROVED");
  const stalledKey=randomUUID(), linkedKey=randomUUID();
  const begin=(key)=>scalar("select public.begin_wallet_deposit($1,$2,4000)",[u,key]);
  const stalled=await begin(stalledKey);
  const linked=await begin(linkedKey);
  assert.equal((await begin(stalledKey)).status,"PENDING");
  await q("update public.wallet_transactions set created_at=now()-interval '3 minutes' where id in ($1,$2)",[stalled.id,linked.id]);
  await q("update public.wallet_transactions set provider_invoice_id='recovery-fixture' where id=$1",[linked.id]);
  assert.deepEqual(await begin(stalledKey),{id:stalled.id,status:"FAILED",payment_url:null,create_invoice:false});
  assert.equal((await begin(linkedKey)).status,"PENDING");
  assert.equal((await begin(randomUUID())).create_invoice,true);
  await db.exec("reset role");
  await q("delete from public.wallet_transactions where user_id=$1",[u]);
  await db.exec("set role service_role");
  const deposit=async (amount,invoice,key=randomUUID())=>{
    const tx=await scalar("select public.begin_wallet_deposit($1,$2,$3)",[u,key,amount]);
    assert.equal(tx.create_invoice,true);
    await q("update public.wallet_transactions set provider_invoice_id=$2 where id=$1",[tx.id,invoice]);
    const repeat=await scalar("select public.begin_wallet_deposit($1,$2,$3)",[u,key,amount]);
    assert.equal(repeat.id,tx.id); assert.equal(repeat.create_invoice,false);
    return tx.id;
  };
  const observe=(id,invoice,status,amount)=>scalar("select public.observe_wallet_deposit($1,$2,$3,$4)",[id,invoice,status,amount]);
  const d1=await deposit(1500,"invoice-1");
  assert.equal(await observe(d1,"invoice-1","paid",null),"AMOUNT_MISMATCH");
  assert.equal(await observe(d1,"invoice-1","paid",1499),"AMOUNT_MISMATCH");
  await assert.rejects(()=>observe(d1,"wrong","paid",1500),/WALLET_INVOICE_MISMATCH/);
  await Promise.all([observe(d1,"invoice-1","paid",1500),observe(d1,"invoice-1","paid",1500)]);
  const d2=await deposit(1500,"invoice-2");
  await observe(d2,"invoice-2","paid",1500);
  assert.deepEqual(await state(),{partner_status:"APPROVED",wallet_balance:"3000.00",total_spent:"0.00",has_unlocked_tiers:false,partner_tier:"LOCKED"});
  const d3=await deposit(3000,"invoice-3");
  await observe(d3,"invoice-3","failed",null);
  await observe(d3,"invoice-3","paid",3000);
  assert.equal((await state()).partner_tier,"STARTER");
  const order=(id,subtotal,expected,{key=randomUUID(),wallet=true,promo=null,discount=0,name="Netflix Premium 1 mois"}={})=>scalar(
    "select public.create_partner_order($1,$2,$3,$4,$5,$6)",[u,key,{order_id:id,assigned_email:userEmail,items:[{name,quantity:1}],
      subtotal_amount:subtotal,discount_amount:discount,promo_code_id:promo,marketing_consent:false},wallet,expected,"fixture"]);
  const key=randomUUID();
  const [original,replay]=await Promise.all([order("ORD-wallet-one",2000,2000,{key}),order("ORD-wallet-one",2000,2000,{key})]);
  assert.equal(original.payment_status,"paid");
  assert.equal(replay.replayed,true);
  assert.equal((await state()).partner_tier,"BRONZE");
  await assert.rejects(()=>order("ORD-wallet-one",2000,2000,{key,name:"Different"}),/PARTNER_REQUEST_CONFLICT/);
  await assert.rejects(()=>order("ORD-stale-price",1000,1000),/PARTNER_QUOTE_CHANGED/);
  await assert.rejects(()=>order("ORD-insufficient",8000,7600),/WALLET_INSUFFICIENT_BALANCE/);
  await assert.rejects(()=>order("ORD-promo-rollback",1000,800,{promo:randomUUID(),discount:200}),/PARTNER_PROMO_UNAVAILABLE/);
  assert.equal(await scalar("select count(*)::int from public.orders"),1);
  const attempts=await Promise.allSettled([order("ORD-parallel-1",4000,3800),order("ORD-parallel-2",4000,3800)]);
  assert.equal(attempts.filter(a=>a.status==="fulfilled").length,1);
  assert.equal((await state()).partner_tier,"SILVER");
  const card=await order("ORD-card",5000,4500,{wallet:false});
  assert.equal(card.payment_status,"unpaid");
  await q("update public.orders set slickpay_invoice_id='order-invoice' where order_id=$1",[card.order_id]);
  const cardCheck=()=>scalar("select public.observe_slickpay_payment($1,'order-invoice','paid',4500)",[card.order_id]);
  await Promise.all([cardCheck(),cardCheck()]);
  assert.equal((await state()).partner_tier,"GOLD");
  assert.equal(Number((await state()).total_spent),10300);
  assert.equal(Number((await state()).wallet_balance),200);
  const paidId=attempts.find(a=>a.status==="fulfilled").value.order_id;
  const refund=()=>scalar("select public.refund_partner_wallet_order($1)",[paidId]);
  assert.equal(await refund(),true); assert.equal(await refund(),false);
  assert.equal(Number((await state()).wallet_balance),4000);
  assert.equal(Number((await state()).total_spent),6500);
  assert.equal((await state()).partner_tier,"SILVER");
  assert.equal((await state()).has_unlocked_tiers,true);
  await assert.rejects(()=>q("update public.orders set status='pending' where order_id=$1",[paidId]),/WALLET_ORDER_REFUNDED/);
  const ledger=await q("select kind,count(*)::int as count from public.wallet_transactions group by kind order by kind");
  assert.deepEqual(ledger,[{kind:"DEPOSIT",count:3},{kind:"PURCHASE",count:2},{kind:"REFUND",count:1}]);
  assert.equal(Number((await state(other)).wallet_balance),0);
  await db.exec("reset role");
  await db.exec(`insert into public.inventory(assigned_order_id,is_used,service,account_email) values
    (null,false,'Netflix','one@example.invalid'),(null,false,'NETFLIX','ONE@example.invalid'),
    (null,false,'Netflix','two@example.invalid'),('used',true,'Netflix','used@example.invalid'),
    (null,false,'Spotify','other@example.invalid')`);
  await db.exec("set role service_role");
  assert.deepEqual(await scalar("select public.partner_netflix_stock()"),{profiles:3,accounts:2});
  await q("update public.orders set items=$2,status='active',expires_at=now()+interval '6 days' where order_id=$1",
    [card.order_id,JSON.stringify([{name:"Netflix Premium 1 mois",quantity:1}])]);
  assert.equal(await scalar("select public.save_partner_order_settings($1,$2,'Client A',true,'fr')",[u,card.order_id]),true);
  assert.equal(await scalar("select public.save_partner_order_settings($1,$2,'Other',false,'fr')",[other,card.order_id]),false);
  const page = "select * from public.partner_order_page($1,'netflix','expiring',0)";
  assert.equal((await q(page,[u]))[0].partner_client_reference,"Client A");
  assert.equal((await q(page,[other])).length,0);
  const month = await scalar("select public.partner_monthly_summary($1,now()-interval '1 day',now()+interval '1 day')",[u]);
  assert.equal(month.spent,6500);
  assert.equal(month.deposits,6000);
  const exported = await q("select * from public.partner_monthly_entries($1,now()-interval '1 day',now()+interval '1 day',0)",[u]);
  assert.ok(exported.some(row=>row.client_reference==="Client A" && row.kind==="ORDER"));
  assert.ok(exported.some(row=>row.kind==="REFUND"));
  const claim = () => q("select * from public.claim_partner_reminders(8)");
  assert.equal((await claim())[0].days_before,7);
  assert.equal((await claim()).length,0);
  assert.deepEqual(await scalar("select public.partner_toolkit($1)",[u]),{subscribed:false,onboarding_complete:true});
  assert.deepEqual(await scalar("select public.partner_toolkit($1)",[other]),{subscribed:false,onboarding_complete:false});
  assert.equal(await scalar("select public.save_partner_resale($1,$2,5678.90)",[other,card.order_id]),false);
  assert.equal(await scalar("select public.save_partner_resale($1,$2,5678.90)",[u,card.order_id]),true);
  assert.deepEqual(await scalar("select public.partner_order_margin($1,$2)",[u,card.order_id]),
    {cost:4500,resale_price:5678.9,gross_margin:1178.9});
  assert.equal(await scalar("select public.partner_order_margin($1,$2)",[other,card.order_id]),null);
  assert.equal((await q(page,[u]))[0].partner_client_reference,"Client A");
  assert.equal(await scalar("select public.open_partner_ticket($1,$2,'Un problème de livraison')",[other,card.order_id]),null);
  assert.ok(await scalar("select public.open_partner_ticket($1,$2,'Un problème de livraison')",[u,card.order_id]));
  await assert.rejects(()=>q("select public.open_partner_ticket($1,$2,'Une seconde demande')",[u,card.order_id]),/partner_ticket_open_per_order/);
  assert.equal(await scalar("select public.subscribe_partner_stock($1,'fr')",[u]),false);
  await db.exec("reset role");
  await db.exec("update public.inventory set is_used=true where lower(service)='netflix'");
  await db.exec("set role service_role");
  assert.equal(await scalar("select public.subscribe_partner_stock($1,'fr')",[u]),true);
  assert.equal((await q("select * from public.claim_partner_stock_alerts(8)")).length,0);
  await db.exec("reset role");
  await db.exec("update public.inventory set is_used=false where account_email='two@example.invalid'");
  await db.exec("set role service_role");
  assert.equal((await q("select * from public.claim_partner_stock_alerts(8)"))[0].user_id,u);
  assert.equal((await q("select * from public.claim_partner_stock_alerts(8)")).length,0);
  assert.equal(await scalar("select has_table_privilege('authenticated','public.partner_support_tickets','select')"),false);
  assert.equal(await scalar("select has_table_privilege('authenticated','public.partner_stock_alerts','select')"),false);
  await q("update public.orders set expires_at=now()+interval '1 day' where order_id=$1",[card.order_id]);
  assert.equal((await claim())[0].days_before,2);
  assert.equal((await claim()).length,0);

  // The new migrations apply to a ledger and a stock that already hold data.
  await db.exec("reset role");
  const ledgerBefore=await q("select id,status,amount,balance_after from public.wallet_transactions order by id");
  await db.exec(await file("../supabase/migrations/20261212124300_block_mismatched_wallet_deposits.sql"));
  await db.exec(await file("../supabase/migrations/20261212124327_netflix_profile_cleanup_queue.sql"));
  await db.exec(await file("../supabase/migrations/20261212125533_wake_operations_for_blocked_deposits.sql"));
  assert.deepEqual(await q("select id,status,amount,balance_after from public.wallet_transactions order by id"),ledgerBefore);
  await db.exec("grant select,insert,update,delete on public.inventory to service_role");
  for (const role of ["anon","authenticated"]) {
    for (const fn of ["claim_wallet_amount_alert(uuid)","finish_wallet_amount_alert(uuid,uuid,boolean)",
      "cancel_order_with_profile_cleanup(text,integer)","restock_cleaned_netflix_profile(uuid,uuid)"]) {
      assert.equal(await scalar("select has_function_privilege($1,$2,'execute')",[role,`public.${fn}`]),false);
    }
  }
  await db.exec("set role service_role");
  const blockedBefore=await state();
  const d4=await deposit(3000,"invoice-4");
  assert.equal(await observe(d4,"invoice-4","paid",2000),"BLOCKED");
  assert.equal(await observe(d4,"invoice-4","paid",3000),"BLOCKED");
  assert.equal(await observe(d4,"invoice-4","failed",null),"BLOCKED");
  const d5=await deposit(3000,"invoice-5");
  assert.equal(await observe(d5,"invoice-5","paid",null),"BLOCKED");
  assert.deepEqual(await state(),blockedBefore);
  assert.equal(await scalar("select provider_amount from public.wallet_transactions where id=$1",[d4]),"2000.00");
  const alertClaims=await Promise.all([1,2].map(()=>scalar("select public.claim_wallet_amount_alert($1)",[d4])));
  const alertClaim=alertClaims.find(Boolean);
  assert.equal(alertClaims.filter(Boolean).length,1);
  assert.equal(await scalar("select public.finish_wallet_amount_alert($1,$2,false)",[d4,alertClaim.claim]),true);
  await db.exec("reset role");
  assert.ok(await scalar("select aura_internal.schedule_operations()"));
  await db.exec("set role service_role");
  const retryClaim=await scalar("select public.claim_wallet_amount_alert($1)",[d4]);
  assert.equal(await scalar("select public.finish_wallet_amount_alert($1,$2,true)",[d4,retryClaim.claim]),true);
  assert.equal(await scalar("select public.claim_wallet_amount_alert($1)",[d4]),null);
  assert.equal(await scalar("select amount_alert_attempts from public.wallet_transactions where id=$1",[d4]),2);

  // A01: applied to a ledger that already holds blocked deposits, the retry
  // spacing leaves every amount untouched and waits after a refused alert.
  await db.exec("reset role");
  const ledgerBeforeSpacing=await q("select id,status,amount,provider_amount,balance_after,amount_alert_sent_at,amount_alert_attempts from public.wallet_transactions order by id");
  await db.exec(await file("../supabase/migrations/20261214150000_space_wallet_amount_alert_retries.sql"));
  assert.deepEqual(await q("select id,status,amount,provider_amount,balance_after,amount_alert_sent_at,amount_alert_attempts from public.wallet_transactions order by id"),ledgerBeforeSpacing);
  for (const role of ["anon","authenticated"]) {
    for (const fn of ["due_wallet_amount_alerts(integer)","finish_wallet_amount_alert(uuid,uuid,boolean)"]) {
      assert.equal(await scalar("select has_function_privilege($1,$2,'execute')",[role,`public.${fn}`]),false);
    }
  }
  await db.exec("set role service_role");
  assert.deepEqual(await scalar("select public.due_wallet_amount_alerts(12)"),[d5]);
  const spacedClaim=await scalar("select public.claim_wallet_amount_alert($1)",[d5]);
  assert.equal(await scalar("select public.finish_wallet_amount_alert($1,$2,false)",[d5,spacedClaim.claim]),true);
  assert.deepEqual(await scalar("select public.due_wallet_amount_alerts(12)"),[]);
  assert.equal(await scalar("select public.claim_wallet_amount_alert($1)",[d5]),null);
  await db.exec("reset role");
  await q("update public.wallet_transactions set amount_alert_claimed_until=now()-interval '1 second' where id=$1",[d5]);
  await db.exec("set role service_role");
  assert.deepEqual(await scalar("select public.due_wallet_amount_alerts(12)"),[d5]);
  const lateClaim=await scalar("select public.claim_wallet_amount_alert($1)",[d5]);
  assert.equal(await scalar("select public.finish_wallet_amount_alert($1,$2,true)",[d5,lateClaim.claim]),true);
  assert.deepEqual(await scalar("select public.due_wallet_amount_alerts(12)"),[]);
  const deposits=await q("select status,count(*)::int as count from public.wallet_transactions where kind='DEPOSIT' group by status order by status");
  assert.deepEqual(deposits,[{status:"BLOCKED",count:2},{status:"CONFIRMED",count:3}]);

  await db.exec("reset role");
  await q("insert into public.orders(order_id,assigned_email,amount,status,payment_status,items,slickpay_invoice_id,expires_at) values ('ORD-bench-cleanup',$1,600,'active','paid','[{\"name\":\"Netflix Premium 1 mois\",\"quantity\":2}]','bench-invoice',now()+interval '10 days')",[userEmail]);
  await q("insert into public.inventory(service,account_email,profile_name,is_used,assigned_order_id) values ('Netflix','cleanup@example.invalid','Aura01',true,'ORD-bench-cleanup'),('Netflix','cleanup@example.invalid','Aura02',true,'ORD-bench-cleanup')");
  await db.exec("set role service_role");
  const stockBefore=await scalar("select public.partner_netflix_stock()");
  const cancelled=await scalar("select public.cancel_order_with_profile_cleanup('ORD-bench-cleanup',null)");
  assert.equal(cancelled.result,"cancelled");
  assert.equal(cancelled.cleanup_inventory_ids.length,2);
  assert.equal((await scalar("select public.cancel_order_with_profile_cleanup('ORD-bench-cleanup',null)")).result,"already_cancelled");
  assert.deepEqual(await q("select status,payment_status,slickpay_invoice_id from public.orders where order_id='ORD-bench-cleanup'"),
    [{status:"cancelled",payment_status:"paid",slickpay_invoice_id:"bench-invoice"}]);
  assert.deepEqual(await scalar("select public.partner_netflix_stock()"),stockBefore);
  await assert.rejects(()=>q("update public.inventory set is_used=false where id=$1",[cancelled.cleanup_inventory_ids[0]]),/inventory_cleanup_state_check/);
  const restocks=await Promise.all([1,2].map(()=>scalar("select public.restock_cleaned_netflix_profile($1,$2)",[cancelled.cleanup_inventory_ids[0],admin])));
  assert.deepEqual(restocks.map(r=>r.result).sort(),["already_restocked","restocked"]);
  assert.equal((await scalar("select public.partner_netflix_stock()")).profiles,stockBefore.profiles+1);
  assert.equal(await scalar("select count(*)::int from public.inventory where cleanup_requested_at is not null"),1);
  // A02: the computed field used by the administrator service filter applies
  // to existing orders and is reserved to the service role.
  await db.exec("reset role");
  await db.exec(await file("../supabase/migrations/20261214160000_admin_order_item_names.sql"));
  assert.equal(await scalar("select public.admin_item_names(o) from public.orders o where order_id='ORD-bench-cleanup'"),"netflix premium 1 mois");
  for (const role of ["anon","authenticated"]) {
    assert.equal(await scalar("select has_function_privilege($1,'public.admin_item_names(public.orders)','execute')",[role]),false);
  }
  assert.equal(await scalar("select has_function_privilege('service_role','public.admin_item_names(public.orders)','execute')"),true);
  console.log("PostgreSQL: candidature, verrouillage, dépôt, doublons, montants, plafonds, débit, paliers, SlickPay, remboursement, dépôts bloqués, alerte unique, reprise espacée des alertes, file de nettoyage Netflix, filtre admin par service et privilèges validés.");
} finally {await db.close();}
