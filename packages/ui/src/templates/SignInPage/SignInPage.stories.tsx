import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, userEvent, within } from 'storybook/test'
import { SignInPage } from './SignInPage.tsx'

const meta = {
  title: 'Templates/Sign-in page',
  component: SignInPage,
  parameters: { layout: 'fullscreen' },
  args: { mode: 'sign-in', onSubmit: fn(), switchHref: '/sign-up' },
} satisfies Meta<typeof SignInPage>
export default meta
type Story = StoryObj<typeof meta>

export const SignIn: Story = {
  play: async ({ args, canvasElement }) => {
    const page = within(canvasElement)
    await userEvent.type(page.getByLabelText('Email'), 'ada@example.com')
    await userEvent.type(page.getByLabelText('Password'), 'correct horse battery')
    await userEvent.click(page.getByRole('button', { name: 'Sign in' }))
    await expect(args.onSubmit).toHaveBeenCalledWith({ email: 'ada@example.com', password: 'correct horse battery' })
  },
}

export const SignUp: Story = { args: { mode: 'sign-up', switchHref: '/sign-in' } }

export const WithGoogle: Story = { args: { googleHref: '/v1/auth/google' } }

export const WrongPassword: Story = { args: { error: "That email and password don't match." } }

export const Pending: Story = { args: { pending: true } }
