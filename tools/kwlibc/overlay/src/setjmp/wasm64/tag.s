# The exception tag longjmp throws (clang -mllvm -wasm-enable-sjlj): one pointer.
	.globl	__c_longjmp
	.weak	__c_longjmp
	.tagtype	__c_longjmp i64
__c_longjmp:
