// One binding type that `cf workers types` can't work out on its own.
// A .ts file, not a .d.ts: tsconfig's skipLibCheck skips .d.ts files, so a
// mistake here would never be reported.
//
// cloudflare.config.ts binds USER_STATE to this Worker's own UserState class by
// the Worker's NAME, and cf only types a Durable Object binding when it is given
// the other Worker's definition. So the generated Env says "a Durable Object of
// unknown class". This narrows it to UserState, as step 17's `wrangler types`
// did, so src/ needs no change. (cf migrate suggests ctx.exports.UserState,
// which is typed; we keep the binding for now.)
declare namespace Cloudflare {
	interface Env {
		USER_STATE: DurableObjectNamespace<import("./src/user-state").UserState>;
		// The same for CompanyUsage (step 20).
		COMPANY_USAGE: DurableObjectNamespace<import("./src/billing/usage").CompanyUsage>;
	}
}

// The narrowing above must not hide a missing binding. __Env is the type cf
// generates from cloudflare.config.ts (.cloudflare/types): if USER_STATE leaves
// the config, or stops being a Durable Object binding, this line fails the
// typecheck.
type UserStateIsBound<T extends true> = T;
type _CheckUserStateIsBound = UserStateIsBound<__Env["USER_STATE"] | __Env["COMPANY_USAGE"] extends DurableObjectNamespace<undefined> ? true : false>;
