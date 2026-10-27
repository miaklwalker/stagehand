import { Script } from '../src/index.ts';


const USER_ID = 1234;

const BranchingScript = new Script({
    name: 'Branching Script',
    description: "This is a script that branches it's execution path"
})
.addPhase('Validate Library Card')
.addStep({
    name: 'Check status',
    handler: async (context) => {
        const userId = context.prompt.text({
            message: 'Please input user id',
            validate: async (input)=> input.length > 4 || input.length < 4 ? 'Too Short' : true
        })

        return { userId }
    }
})
